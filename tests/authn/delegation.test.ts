import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { attenuate, type Grant } from "../../src/delegation/client";
import { appendMacaroon, readMacaroon, verifyMacaroon, writeMacaroon } from "../../src/delegation/macaroon";
import { delegationOperations } from "../../src/delegation/policy";
import { mintDelegation, projectionSignature, verifyDelegation } from "../../src/delegation/proof";
import { DelegationLifecycle } from "../../src/authn/delegation";
import { MemoryAuthnRepository } from "../../src/authn/repository";
import { AuthenticationService } from "../../src/authn/service";
import type { AuthnConfig } from "../../src/authn/types";
import type { ServiceGlobalConfig } from "../../src/lib";

const audience = "reports-api";
const subjectId = "reader";
const epoch = 1_800_000_000;
const secret = new Uint8Array(32).fill(78);
const keep = (actionId: string): Grant => ({ actionId, mode: "keep" });
const select = (actionId: string, resourceScopeId = "org-blue"): Grant => ({
  actionId, mode: "resource", resourceScopeId, resourceType: "Report", resourceId: "r-17",
});
const read = keep("readReport");
const delegate = keep("attenuate");
const renew = keep("renew");

async function fixture(options: Partial<AuthnConfig> = {}) {
  let time = epoch;
  const config: AuthnConfig = { issuer: "https://auth.test/", privateJwk: {}, publicJwks: [], keyId: "test",
    algorithm: "ES256", accessTokenSeconds: 1_200, refreshTokenSeconds: 3_600, allowedAudiences: [audience],
    maxScopeClaims: 64, oidcProviders: [], ...options };
  const service: ServiceGlobalConfig & { delegation: NonNullable<ServiceGlobalConfig["delegation"]> } = {
    version: "r1", schemaVersion: "1", staticEntities: [], snippets: {},
    authDescriptor: { version: "v1", operations: [{
      operationId: "getReport", actionId: "readReport", method: "GET", pathPattern: "^/reports/(?<id>[^/]+)$",
      resourceType: "Report", resourceId: { source: "path_group", name: "id" }, resourceScopeId: { source: "literal", value: "org-blue" },
    }] },
    delegation: { renewable: true, operations: ["getReport"], policy: "", window: { defaultSeconds: 60 } },
  };
  const repo = new MemoryAuthnRepository();
  await repo.putSubject({ subjectId, kind: "User", displayName: "Reader", status: "active", createdAt: "", updatedAt: "" });
  const source = { key: () => secret, policy: vi.fn(async () => structuredClone(service)) };
  const clock = () => time * 1000;
  const lifecycle = new DelegationLifecycle(repo, config, source, clock);
  return {
    service, source, repo, lifecycle, auth: new AuthenticationService(repo, config, { now: clock, delegation: source }),
    at: (seconds: number) => { time = epoch + seconds; },
    groups: (...groupIds: string[]) => repo.setEntitlements(subjectId, audience, [{ scopeId: "auth-scope", groupIds, roleIds: [], pathGrants: [] }]),
    issue: () => lifecycle.issue(subjectId, audience),
    verify: (token: string) => verifyDelegation(token, audience, secret, time),
    expires: async (token: string) => (await verifyDelegation(token, audience, secret, time)).proof.window.expiresAt - epoch,
  };
}

describe("delegation window policy", () => {
  const cases: [string, string[], number | undefined, boolean, number][] = [
    ["default", [], undefined, false, 300],
    ["long group above default", ["long"], undefined, false, 600],
    ["short group", ["short"], undefined, false, 60],
    ["matching groups", ["long", "short"], undefined, false, 60],
    ["matching groups reversed", ["short", "long"], undefined, true, 60],
    ["principal raises limit", ["long", "short"], 720, false, 720],
    ["principal lowers limit", ["short", "long"], 45, true, 45],
  ];

  it.each(cases)("applies %s at issue and renewal", async (_label, groups, principal, reversed, expected) => {
    const state = await fixture();
    state.groups(...groups);
    const groupLimits = [{ id: "long", seconds: 600 }, { id: "short", seconds: 60 }];
    state.service.delegation.window = { defaultSeconds: 300, groups: reversed ? groupLimits.reverse() : groupLimits,
      ...(principal ? { principals: [{ id: subjectId, seconds: principal }] } : {}) };
    const origin = await state.issue();
    expect(await state.expires(origin.accessToken)).toBe(expected);
    state.at(10);
    const renewed = await state.lifecycle.renew(origin.accessToken);
    expect(await state.expires(renewed.accessToken)).toBe(10 + expected);
  });

  it("uses current policy for new windows without changing signed windows", async () => {
    const state = await fixture();
    state.service.delegation.window.defaultSeconds = 300;
    const { accessToken: original } = await state.issue();
    state.at(60);
    state.service.version = "r2";
    state.service.delegation.window.defaultSeconds = 60;
    expect(await state.expires((await state.issue()).accessToken)).toBe(120);
    const shorter = (await state.lifecycle.renew(original)).accessToken;
    expect(await state.expires(shorter)).toBe(120);
    state.at(90);
    state.service.version = "r3";
    state.service.delegation.window.defaultSeconds = 600;
    expect(await state.expires((await state.lifecycle.renew(shorter)).accessToken)).toBe(690);
    expect(await state.expires(shorter)).toBe(120);
    state.at(299);
    expect(await state.expires(original)).toBe(300);
    state.at(300);
    await expect(state.verify(original)).rejects.toThrow();
  });

  it("uses current group membership at the same policy revision", async () => {
    const state = await fixture();
    state.service.delegation.window = { defaultSeconds: 300, groups: [{ id: "limited", seconds: 60 }] };
    const origin = await state.issue();
    expect(await state.expires(origin.accessToken)).toBe(300);
    state.at(60);
    state.groups("limited");
    expect(await state.expires((await state.issue()).accessToken)).toBe(120);
    expect(await state.expires((await state.lifecycle.renew(origin.accessToken)).accessToken)).toBe(120);
    state.at(299);
    expect(await state.expires(origin.accessToken)).toBe(300);
    state.at(300);
    await expect(state.verify(origin.accessToken)).rejects.toThrow();
  });

  it.each([undefined, 0, -3, 1.5, NaN, Infinity, 2 ** 31, "60"])("rejects invalid duration %s", async (duration) => {
    const { service } = await fixture();
    service.delegation.window.defaultSeconds = duration as number;
    expect(() => delegationOperations(service)).toThrow();
  });

  it.each(["groups", "principals"] as const)("rejects duplicate %s duration overrides", async (type) => {
    const { service } = await fixture();
    service.delegation.window[type] = [{ id: "duplicate", seconds: 60 }, { id: "duplicate", seconds: 90 }];
    expect(() => delegationOperations(service)).toThrow(/duplicate/);
  });
});

describe("delegation lifecycle", () => {
  it("renews a descendant directly after its intermediate window lapses", async () => {
    const state = await fixture();
    const root = await state.issue();
    const session = await state.repo.getDelegationSession(root.originSessionId!);
    const middle = await attenuate(root.accessToken, [read, delegate, renew]);
    const leaf = await attenuate(middle, [select("readReport"), renew]);
    expect((await state.verify(leaf)).proof.window).toEqual((await state.verify(root.accessToken)).proof.window);
    state.at(40);
    const first = (await state.lifecycle.renew(leaf)).accessToken;
    expect(await state.expires(first)).toBe(100);
    expect((await state.verify(first)).proof.window.depth).toBe(2);
    expect(await state.expires(middle)).toBe(60);
    state.at(70);
    const second = (await state.lifecycle.renew(first)).accessToken;
    expect(await state.expires(second)).toBe(130);
    expect((await state.verify(second)).grants).toEqual([select("readReport"), renew]);
    await expect(state.lifecycle.renew(middle)).rejects.toThrow();
    expect(await state.repo.getDelegationSession(root.originSessionId!)).toEqual(session);
    state.at(130);
    await expect(state.lifecycle.renew(second)).rejects.toThrow();
    const audit = JSON.stringify(state.repo.events);
    expect(audit).toContain('"revision":"r1","duration":60');
    expect(audit).not.toContain("c2d2.");
    expect(audit).not.toContain("signature");
  });

  it.each([
    ["session", 1_200, 100], ["family", 100, 1_200],
  ] as const)("caps issuance and renewal at the fixed %s deadline", async (_name, accessTokenSeconds, refreshTokenSeconds) => {
    const state = await fixture({ accessTokenSeconds, refreshTokenSeconds });
    state.service.delegation.window.defaultSeconds = 300;
    const root = await state.issue();
    expect(await state.expires(root.accessToken)).toBe(100);
    state.at(70);
    const leaf = await attenuate(root.accessToken, [read, renew]);
    const renewed = await state.lifecycle.renew(leaf);
    expect(await state.expires(renewed.accessToken)).toBe(100);
    state.at(100);
    await expect(state.verify(renewed.accessToken)).rejects.toThrow();
    await expect(state.lifecycle.renew(renewed.accessToken)).rejects.toThrow();
  });

  it("enforces ancestor NotAfter and never restores dropped controls", async () => {
    const state = await fixture();
    const root = await state.issue();
    const middle = await attenuate(root.accessToken, [read, select("attenuate"), renew], { notAfter: epoch + 90 });
    await expect(attenuate(middle, [read, renew])).rejects.toThrow();
    await expect(attenuate(middle, [select("readReport", "org-green"), renew])).rejects.toThrow();
    await expect(attenuate(middle, [select("readReport"), renew], { notAfter: epoch + 91 })).rejects.toThrow();
    const leaf = await attenuate(middle, [select("readReport"), renew]);
    state.service.delegation.window.defaultSeconds = 600;
    state.at(30);
    const renewed = (await state.lifecycle.renew(leaf)).accessToken;
    expect(await state.expires(renewed)).toBe(90);
    await expect(attenuate(leaf, [select("readReport")])).rejects.toThrow();
    const dropRenew = await attenuate(root.accessToken, [read, delegate]);
    const noRenew = await attenuate(dropRenew, [read]);
    await expect(attenuate(dropRenew, [read, renew])).rejects.toThrow();
    await expect(state.lifecycle.renew(noRenew)).rejects.toThrow(/did not retain/);
    const earlyCutoff = await attenuate(root.accessToken, [read, renew], { notAfter: epoch + 35 });
    expect(await state.expires(earlyCutoff)).toBe(60);
    state.at(35);
    await expect(state.verify(earlyCutoff)).rejects.toThrow();
    await expect(state.lifecycle.renew(earlyCutoff)).rejects.toThrow();
    state.at(90);
    await expect(state.verify(renewed)).rejects.toThrow();
  });

  it("requires the originating session, not a second session for that principal", async () => {
    const state = await fixture();
    const root = await state.issue();
    const unrelated = await state.issue();
    const leaf = await attenuate(root.accessToken, [read, renew]);
    state.at(1);
    expect(await state.auth.revokeOriginSession("different-subject", root.originSessionId!)).toBe(false);
    expect(await state.auth.revokeOriginSession(subjectId, root.originSessionId!)).toBe(true);
    await expect(state.lifecycle.renew(leaf)).rejects.toThrow(/originating session/);
    await expect(state.lifecycle.renew(unrelated.accessToken)).resolves.toBeDefined();
    state.at(59);
    expect(await state.expires(leaf)).toBe(60);
    state.at(60);
    await expect(state.verify(leaf)).rejects.toThrow();
  });

  it("fails closed when an authoritative source is unavailable", async () => {
    const state = await fixture();
    const origin = await state.issue();
    state.at(1);
    state.source.policy.mockRejectedValueOnce(new Error("policy unavailable"));
    await expect(state.issue()).rejects.toThrow(/policy unavailable/);
    state.source.policy.mockRejectedValueOnce(new Error("policy unavailable"));
    await expect(state.lifecycle.renew(origin.accessToken)).rejects.toThrow(/policy unavailable/);
    vi.spyOn(state.repo, "entitlementsFor").mockRejectedValueOnce(new Error("membership unavailable"))
      .mockRejectedValueOnce(new Error("membership unavailable"));
    await expect(state.issue()).rejects.toThrow(/membership unavailable/);
    await expect(state.lifecycle.renew(origin.accessToken)).rejects.toThrow(/membership unavailable/);
    vi.spyOn(state.repo, "getDelegationSession").mockRejectedValue(new Error("session store unavailable"));
    await expect(state.lifecycle.renew(origin.accessToken)).rejects.toThrow(/session store unavailable/);
    const mac = await projectionSignature(secret, audience, subjectId, epoch + 1);
    await expect(state.lifecycle.projection(audience, subjectId, epoch + 1, mac)).resolves.toMatchObject({ sub: subjectId });
    expect(await state.expires(origin.accessToken)).toBe(60);
  });
});

describe("delegation proof", () => {
  const root = { audience, subjectId, sessionId: "s", familyId: "f", registry: "registry", expiresAt: epoch + 600, renewable: true };
  function parse(token: string) {
    const [, proof, window] = token.split(".");
    return { macaroon: proof!, window: JSON.parse(Buffer.from(window!, "base64url").toString()) };
  }
  const encode = ({ macaroon, window }: ReturnType<typeof parse>) =>
    `c2d2.${macaroon}.${Buffer.from(JSON.stringify(window)).toString("base64url")}`;
  const mac = (key: Uint8Array, domain: string, value: unknown) => createHmac("sha256", key)
    .update(`c2d2:${domain}:${JSON.stringify(value)}`).digest("base64url");

  it("uses a first-party macaroon with a separately authenticated access window", async () => {
    const rootToken = await mintDelegation(root, secret, epoch + 60);
    const proof = parse(rootToken);
    const key = Uint8Array.from(Buffer.from(mac(secret, "macaroon-key", null), "base64url"));
    const minted = readMacaroon(proof.macaroon);
    expect(await verifyMacaroon(key, minted)).toBe(true);
    expect(minted.terms).toEqual([JSON.stringify(root)]);
    expect(proof.window.signature).toBe(mac(secret, "window", [Buffer.from(minted.nonce).toString("base64url"), root, [], 0, epoch + 60]));
    const child = parse(await attenuate(rootToken, [read]));
    const verified = readMacaroon(child.macaroon);
    expect(await verifyMacaroon(key, verified)).toBe(true);
    expect(verified.nonce).toEqual(minted.nonce);
    expect(verified.terms).toHaveLength(2);
    expect(JSON.parse(verified.terms[1]!)).toMatchObject({ grants: [read] });
    expect(child.window).toEqual(proof.window);
  });

  it("rejects malformed and widened chains even with a valid macaroon signature", async () => {
    const rootToken = await mintDelegation(root, secret, epoch + 60);
    const middle = await attenuate(rootToken, [select("readReport"), delegate], { notAfter: epoch + 20 });
    const verify = (token: string) => verifyDelegation(token, audience, secret, epoch);
    for (const restrictions of [{ grants: [read] }, { grants: [keep("updateReport")] }, { grants: [renew] },
      { grants: [select("readReport")], notAfter: epoch + 21 }, { grants: [read, read] }]) {
      const block = { id: "attempt", ...restrictions };
      const proof = parse(middle);
      const appended = await appendMacaroon(readMacaroon(proof.macaroon), JSON.stringify(block));
      await expect(verify(encode({ ...proof, macaroon: writeMacaroon(appended) }))).rejects.toThrow();
    }
    const original = parse(middle);
    for (const proof of [{ ...original, window: { ...original.window, expiresAt: epoch + 61 } },
      { ...original, window: { ...original.window, unknown: true } },
      { ...original, macaroon: original.macaroon.slice(1) }]) {
      await expect(verify(encode(proof))).rejects.toThrow();
    }
    await expect(verifyDelegation(middle, audience, new Uint8Array(32), epoch)).rejects.toThrow();
    await expect(verify(`${middle}=`)).rejects.toThrow();
    await expect(verify(middle.slice(0, -1))).rejects.toThrow();
    const legacy = middle.replace(/^c2d2\./, "c2d1.");
    await expect(verify(legacy)).rejects.toThrow();
  });

  it("binds a window to the macaroon nonce even for identical root claims", async () => {
    const one = parse(await mintDelegation(root, secret, epoch + 60));
    const two = parse(await mintDelegation(root, secret, epoch + 120));
    await expect(verifyDelegation(encode({ ...two, window: one.window }), audience, secret, epoch)).rejects.toThrow();
  });

  it("binds a renewed window only to its proof prefix and descendants", async () => {
    const state = await fixture();
    const origin = await state.issue();
    const middle = await attenuate(origin.accessToken, [delegate, renew, read]);
    const child = await attenuate(middle, [delegate, renew, select("readReport")]);
    const sibling = await attenuate(middle, [delegate, renew, select("readReport")]);
    const otherOrigin = await state.issue();
    state.at(20);
    const renewed = (await state.lifecycle.renew(child)).accessToken;
    const window = parse(renewed).window;
    for (const target of [origin.accessToken, middle, sibling, otherOrigin.accessToken]) {
      await expect(state.verify(encode({ ...parse(target), window }))).rejects.toThrow();
    }
    const otherMiddle = await attenuate(otherOrigin.accessToken, [delegate, renew, read]);
    const otherChild = await attenuate(otherMiddle, [delegate, renew, select("readReport")]);
    await expect(state.verify(encode({ ...parse(otherChild), window }))).rejects.toThrow();
    const grandchild = await attenuate(renewed, [select("readReport")]);
    state.at(65);
    expect(await state.expires(grandchild)).toBe(80);
  });
});
