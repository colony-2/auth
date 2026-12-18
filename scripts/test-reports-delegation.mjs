import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import { unstable_startWorker } from "wrangler";
import { attenuate } from "authz-worker/delegation";

const reports = "reports-api";
const other = "projects-api";
const issuer = "https://reports-auth.test/";
const profile = { credentialProfile: "delegation-v1" };
const read = { actionId: "readReport", mode: "keep" };
const exact = { ...read, mode: "resource", resourceScopeId: "org-blue", resourceType: "Report", resourceId: "r-17" };
const report = (owner, id = "r-17") => `/orgs/${owner}/reports/${id}`;
const blue = report("org-blue");
const green = report("org-green");

const descriptor = {
  version: "reports-v1",
  operations: [
    {
      operationId: "getReport", actionId: "readReport", method: "GET", targetKind: "resource", resourceType: "Report",
      pathPattern: "^/orgs/(?<owner>org-(?:blue|green))/reports/(?<id>r-[a-z0-9]+)$",
      resourceId: { source: "path_group", name: "id" }, resourceScopeId: { source: "path_group", name: "owner" },
    },
    {
      operationId: "editReport", method: "PUT", targetKind: "resource", resourceType: "Report",
      pathPattern: "^/orgs/(?<owner>org-(?:blue|green))/reports/(?<id>r-[a-z0-9]+)$",
      resourceId: { source: "path_group", name: "id" }, resourceScopeId: { source: "path_group", name: "owner" },
    },
    {
      operationId: "bulkList", method: "GET", targetKind: "scope", resourceType: "Collection",
      pathPattern: "^/orgs/org-blue/reports/(?:all|r-ambiguous)$", resourceId: { source: "literal", value: "reports" },
    },
  ],
};

const serviceConfig = {
  authDescriptor: descriptor,
  globalPolicy: "permit(principal, action, resource);",
  delegation: {
    operations: ["getReport", "editReport"], renewable: true, window: { defaultSeconds: 300 },
    policy: 'permit(principal == Principal::"report-reader", action == Action::"attenuate", resource is Report) when { resource.scope_id == "org-blue" || resource.scope_id == "org-green" };',
  },
};

function value(text, type = "plain_text") { return { type, value: text }; }

async function relay(worker, request) {
  return worker.fetch(request.url, { method: request.method, headers: request.headers,
    ...(["GET", "HEAD"].includes(request.method) || request.body === null ? {} : { body: await request.arrayBuffer() }) });
}

async function fetchPath(worker, path, { method = "GET", body, token, headers } = {}) {
  return worker.fetch(`http://fixture.local${path}`, { method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function checked(response, status) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return text ? JSON.parse(text) : null;
}

async function offline(token, grants, options) {
  const fetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("unexpected holder network access"); };
  try { return await attenuate(token, grants, options); } finally { globalThis.fetch = fetch; }
}

export async function runReportsDelegationTests() {
  const persist = await mkdtemp(join(tmpdir(), "auth-reports-"));
  const workers = [];
  const keys = { [reports]: randomBytes(32).toString("base64url"), [other]: randomBytes(32).toString("base64url") };
  const internal = randomUUID();
  const admin = randomUUID();
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = { ...await exportJWK(privateKey), kid: "reports-test", alg: "ES256" };
  const publicJwk = { ...await exportJWK(publicKey), kid: "reports-test", alg: "ES256", use: "sig" };
  async function start(config, entrypoint, bindings) {
    const worker = await unstable_startWorker({ config, entrypoint, bindings, envFiles: [], sendMetrics: false,
      dev: { persist, watch: false, inspector: false, server: { port: 0 }, logLevel: "error" } });
    workers.push(worker);
    await worker.ready;
    return worker;
  }
  let forwarded = 0;
  try {
    execFileSync("npx", ["--no-install", "wrangler", "d1", "migrations", "apply", "authz-control-plane", "--local",
      "--config", "wrangler.authn.jsonc", "--persist-to", persist], { stdio: "pipe" });
    const auth = await start("wrangler.authn.jsonc", "src/authn/worker.ts", {
      JWT_ISSUER: value(issuer), JWT_KEY_ID: value("reports-test"), JWT_PRIVATE_JWK: value(JSON.stringify(privateJwk), "secret_text"),
      JWT_PUBLIC_JWKS: value(JSON.stringify({ keys: [publicJwk] }), "secret_text"), INTERNAL_AUTH_TOKEN: value(internal, "secret_text"),
      BOOTSTRAP_ENABLED: value("true"), ALLOWED_AUDIENCES: value(`${reports},${other}`),
      DELEGATION_KEYS: value(JSON.stringify(keys), "secret_text"),
    });
    const gatewayBindings = (audience) => ({
      SERVICE_IDENTIFIER: value(audience), JWT_ISSUER: value(issuer), JWKS_URL: value(`${issuer}.well-known/jwks.json`),
      DELEGATION_KEY: value(keys[audience], "secret_text"), ADMIN_TOKEN: value(admin, "secret_text"),
      SCOPE_RESOLUTION: value(JSON.stringify([{ type: "header", header: "x-scope-id", pattern: "^(?<scopeId>reports-shared)$" }])),
      AUTHN: { type: "fetcher", fetcher: (request) => relay(auth, request) },
      UPSTREAM: { type: "fetcher", fetcher(request) {
        forwarded += 1;
        return Response.json({
          authScope: request.headers.get("x-authz-scope-id"), owner: request.headers.get("x-authz-resource-scope-id"),
          resourceId: request.headers.get("x-authz-resource-id"), action: request.headers.get("x-authz-action"),
          bearerForwarded: request.headers.has("authorization"), spoofedHeaderForwarded: request.headers.has("x-authz-untrusted"),
        });
      } },
    });
    const proxy = await start("wrangler.jsonc", "src/test-proxy.ts", gatewayBindings(reports));
    const otherProxy = await start("wrangler.jsonc", "src/test-proxy.ts", gatewayBindings(other));
    const unconfigured = gatewayBindings(reports);
    delete unconfigured.DELEGATION_KEY;
    const withoutKey = await start("wrangler.jsonc", "src/test-proxy.ts", unconfigured);
    const embedded = await start("wrangler.jsonc", "tests/fixtures/reports/embedded.ts", gatewayBindings(reports));
    const publish = (worker, type, body) => fetchPath(worker, `/internal/${type}-config/publish`, { method: "POST", body, headers: { "x-admin-token": admin } });
    for (const worker of [proxy, otherProxy]) {
      await checked(await publish(worker, "service", { ...serviceConfig, version: "reports-service-1" }), 200);
      await checked(await publish(worker, "scope", { scopeId: "reports-shared", version: "reports-scope-1" }), 200);
    }
    await checked(await publish(proxy, "service", { ...serviceConfig, delegation: { ...serviceConfig.delegation, window: {} } }), 400);
    await checked(await publish(proxy, "service", { ...serviceConfig, delegation: { ...serviceConfig.delegation, operations: ["bulkList"] } }), 400);
    await checked(await fetchPath(auth, "/internal/bootstrap", { method: "POST", headers: { "x-internal-auth-token": internal }, body: {
      users: ["report-reader", "no-delegation"].map((username) => ({ subjectId: username, username, password: "fixture-password", displayName: username })),
    } }), 200);
    async function login(audience, username = "report-reader", extra = profile) {
      return checked(await fetchPath(auth, "/auth/login", { method: "POST", body: { username, audience, password: "fixture-password", ...extra } }), 200);
    }
    const get = (worker, path, token, method) => fetchPath(worker, path, { token, method,
      headers: { "x-authz-untrusted": "remove-me", "x-scope-id": "reports-shared" } });
    const root = await login(reports);
    const kept = await offline(root.accessToken, [read]);
    const narrowed = await offline(root.accessToken, [exact]);
    for (const token of [root.accessToken, kept, narrowed]) {
      assert.deepEqual(await checked(await get(proxy, blue, token), 200), { authScope: "reports-shared", owner: "org-blue", resourceId: "r-17",
        action: "readReport", bearerForwarded: false, spoofedHeaderForwarded: false });
    }
    for (const token of [root.accessToken, kept]) {
      const response = await checked(await get(proxy, green, token), 200);
      assert.equal(response.owner, "org-green");
      assert.equal(response.authScope, "reports-shared");
      assert.equal(response.resourceId, "r-17");
    }
    const beforeDenials = forwarded;
    for (const path of [green, report("org-blue", "r-18"), report("org-blue", "all"), report("org-blue", "r-ambiguous"), "/unmatched"]) {
      await checked(await get(proxy, path, narrowed), 403);
    }
    await checked(await get(proxy, blue, narrowed, "PUT"), 403);
    await checked(await get(proxy, blue, await offline(root.accessToken, [{ actionId: "unregistered", mode: "keep" }])), 403);
    await checked(await get(proxy, blue, await offline(root.accessToken, [read], { notAfter: Math.floor(Date.now() / 1000) })), 401);
    await checked(await get(otherProxy, blue, narrowed), 401);
    const otherBearer = (await login(other)).accessToken;
    await checked(await get(proxy, blue, otherBearer), 401);
    await checked(await get(withoutKey, blue, narrowed), 403);
    const notDelegable = (await login(reports, "no-delegation")).accessToken;
    await checked(await get(proxy, blue, await offline(notDelegable, [read])), 403);
    assert.equal(forwarded, beforeDenials, "denied traffic reached the upstream");
    await checked(await get(proxy, blue, notDelegable), 200);
    await checked(await get(proxy, blue, (await login(reports, "report-reader", {})).accessToken), 200);
    const embeddedResult = await checked(await get(embedded, blue, narrowed), 200);
    assert.equal(embeddedResult.resource.scopeId, "org-blue");
    assert.equal(embeddedResult.bearerForwarded, false);
    assert.equal(embeddedResult.spoofedHeaderForwarded, false);
    await checked(await get(embedded, green, narrowed), 403);
    await checked(await get(embedded, "/unmatched", narrowed), 403);
    await checked(await get(embedded, blue, otherBearer), 401);
    console.log("PASS Reports independent offline attenuation, canonical ownership and isolation");

    const renew = (token) => fetchPath(auth, "/auth/delegations/renew", { method: "POST", token });
    const [bearerFormat, innerProof, signedWindow] = narrowed.split(".");
    assert.equal(bearerFormat, "c2d2");
    const native = JSON.parse(Buffer.from(innerProof, "base64url").toString());
    const rejected = [
      { ...native, s64: Buffer.alloc(32).toString("base64url") },
      { ...native, c: [native.c[0], { ...native.c[1], v64: "AA" }] },
      { ...native, c: native.c.slice(0, 1) },
    ];
    const beforeProofDenials = forwarded;
    for (const invalid of rejected) {
      const candidate = `${bearerFormat}.${Buffer.from(JSON.stringify(invalid)).toString("base64url")}.${signedWindow}`;
      await checked(await get(proxy, blue, candidate), 401);
      await checked(await renew(candidate), 401);
    }
    assert.equal(forwarded, beforeProofDenials, "an invalid proof reached the upstream");
    console.log("PASS Reports Worker rejects malformed, altered and truncated native proofs");
    await checked(await renew(narrowed), 401);
    const renewable = await offline(root.accessToken, [exact, { ...exact, actionId: "attenuate" }, { actionId: "renew", mode: "keep" }]);
    const fresh = await checked(await renew(renewable), 200);
    assert.equal(fresh.expiresIn, 300);
    await checked(await get(proxy, blue, fresh.accessToken), 200);
    await checked(await get(proxy, green, fresh.accessToken), 403);
    const handoffAfterRenewal = await offline(fresh.accessToken, [exact]);
    await checked(await get(proxy, blue, handoffAfterRenewal), 200);
    await checked(await get(proxy, green, handoffAfterRenewal), 403);
    await checked(await renew(handoffAfterRenewal), 401);
    console.log("PASS Reports Worker-native macaroon issuance and renewal interoperate with the offline TypeScript holder");
    const shorterPolicy = { ...serviceConfig, version: "reports-service-2",
      delegation: { ...serviceConfig.delegation, window: { defaultSeconds: 60 } } };
    await checked(await publish(proxy, "service", shorterPolicy), 200);
    assert.equal((await login(reports)).expiresIn, 60);
    assert.equal((await checked(await renew(fresh.accessToken), 200)).expiresIn, 60);
    await checked(await get(proxy, blue, fresh.accessToken), 200);
    await checked(await publish(proxy, "service", { ...shorterPolicy, globalPolicy: "forbid(principal, action, resource);" }), 200);
    await checked(await get(proxy, blue, fresh.accessToken), 403);
    await checked(await publish(proxy, "service", shorterPolicy), 200);
    const jwt = (await login(reports, "report-reader", {})).accessToken;
    const invalidate = (token) => fetchPath(auth, `/auth/delegations/sessions/${root.originSessionId}`, { method: "DELETE", token });
    await checked(await invalidate(fresh.accessToken), 401);
    await checked(await invalidate(jwt), 204);
    await checked(await renew(fresh.accessToken), 401);
    await checked(await get(proxy, blue, fresh.accessToken), 200);
    console.log("PASS Reports recipient renewal and originating-session cutoff");
  } finally {
    await Promise.allSettled(workers.reverse().map((worker) => worker.dispose()));
    await rm(persist, { recursive: true, force: true });
  }
}

if (import.meta.main) await runReportsDelegationTests();
