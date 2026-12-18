import { decodeBytes, encodeBytes, hmac, hmacKey } from "./crypto.ts";
import { appendMacaroon, maxBearerLength, maxDepth, mintMacaroon, readMacaroon, verifyMacaroon, writeMacaroon } from "./macaroon.ts";

export type Grant =
  | { actionId: string; mode: "keep" }
  | { actionId: string; mode: "resource"; resourceScopeId: string; resourceType: string; resourceId: string };

export interface DelegationRoot {
  audience: string;
  subjectId: string;
  sessionId: string;
  familyId: string;
  registry: string;
  expiresAt: number;
  renewable: boolean;
}

interface Block {
  id: string;
  grants: Grant[];
  notAfter?: number;
}

interface Window {
  depth: number;
  expiresAt: number;
  signature: string;
}

interface Proof {
  root: DelegationRoot;
  blocks: Block[];
  macaroon: string;
  nonce: string;
  window: Window;
}

const prefix = "c2d2.";
const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export class DelegationError extends Error {}

function requireProof(condition: unknown): asserts condition {
  if (!condition) throw new DelegationError("invalid delegation credential or restriction");
}

export function delegationKey(secret: string): Uint8Array<ArrayBuffer> {
  const key = decodeBytes(secret);
  requireProof(key.length === 32);
  return key;
}

function sign(secret: Uint8Array<ArrayBuffer>, domain: string, value: unknown) {
  return hmac(secret, message(domain, value));
}

function message(domain: string, value: unknown): Uint8Array<ArrayBuffer> {
  return utf8.encode(`c2d2:${domain}:${JSON.stringify(value)}`);
}

export async function delegationDigest(value: unknown): Promise<string> {
  return encodeBytes(new Uint8Array(await crypto.subtle.digest("SHA-256", message("digest", value))));
}

function record(value: unknown): Record<string, unknown> {
  requireProof(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  requireProof(typeof value === "string" && value.length > 0 && value.length <= 256);
  return value;
}

function integer(value: unknown): number {
  requireProof(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}

function signature(value: unknown): string {
  requireProof(decodeBytes(value).length === 32);
  return value as string;
}

function normalizeBlock(id: unknown, grants: unknown, notAfter: unknown): Block {
  requireProof(Array.isArray(grants) && grants.length <= 32);
  const seen = new Set<string>();
  return {
    id: text(id),
    grants: grants.map((value): Grant => {
      const input = record(value);
      const actionId = text(input.actionId);
      requireProof(!seen.has(actionId));
      seen.add(actionId);
      if (input.mode === "keep") {
        requireProof(Object.keys(input).length === 2);
        return { actionId, mode: "keep" };
      }
      requireProof(input.mode === "resource" && actionId !== "renew" && Object.keys(input).length === 5);
      return { actionId, mode: "resource", resourceScopeId: text(input.resourceScopeId),
        resourceType: text(input.resourceType), resourceId: text(input.resourceId) };
    }),
    ...(notAfter === undefined ? {} : { notAfter: integer(notAfter) }),
  };
}

function normalizeRoot(root: unknown): DelegationRoot {
  const input = record(root);
  requireProof(typeof input.renewable === "boolean");
  return { audience: text(input.audience), subjectId: text(input.subjectId), sessionId: text(input.sessionId),
    familyId: text(input.familyId), registry: text(input.registry), expiresAt: integer(input.expiresAt), renewable: input.renewable };
}

function serialize(macaroon: string, window: Window): string {
  const token = `${prefix}${macaroon}.${encodeBytes(utf8.encode(JSON.stringify(window)))}`;
  requireProof(token.length <= maxBearerLength);
  return token;
}

export function isDelegation(credential: string | undefined): credential is string {
  return !!credential?.startsWith(prefix);
}

function parse(credential: string) {
  try {
    requireProof(isDelegation(credential) && credential.length <= maxBearerLength);
    const [token, encodedWindow, ...rest] = credential.slice(prefix.length).split(".");
    requireProof(token && encodedWindow && rest.length === 0);
    const input = record(JSON.parse(utf8Decoder.decode(decodeBytes(encodedWindow))));
    const window = { depth: integer(input.depth), expiresAt: integer(input.expiresAt), signature: signature(input.signature) };
    requireProof(serialize(token, window) === credential);
    const macaroon = readMacaroon(token);
    const { nonce, terms: [rootTerm, ...blockTerms] } = macaroon;
    requireProof(window.depth <= blockTerms.length);
    const root = normalizeRoot(JSON.parse(rootTerm));
    requireProof(JSON.stringify(root) === rootTerm);
    const blocks = blockTerms.map((term) => {
      const inputBlock = record(JSON.parse(term));
      const block = normalizeBlock(inputBlock.id, inputBlock.grants, inputBlock.notAfter);
      requireProof(JSON.stringify(block) === term);
      return block;
    });
    const proof: Proof = { root, blocks, macaroon: token, nonce: encodeBytes(nonce), window };
    return { proof, macaroon };
  } catch {
    throw new DelegationError("invalid delegation credential");
  }
}

export function matchesResource(grant: Extract<Grant, { mode: "resource" }>, target: {
  resourceScopeId: string; resourceType: string; resourceId: string;
}): boolean {
  return grant.resourceScopeId === target.resourceScopeId && grant.resourceType === target.resourceType && grant.resourceId === target.resourceId;
}

function checkRestrictions(root: DelegationRoot, blocks: Block[]): number {
  let hardExpiry = root.expiresAt;
  let previous: Map<string, Grant> | undefined;
  for (const block of blocks) {
    const attenuate = previous?.get("attenuate");
    requireProof(!previous || attenuate);
    for (const grant of block.grants) {
      const inherited = previous?.get(grant.actionId);
      requireProof(!previous || inherited);
      requireProof(grant.actionId !== "renew" || root.renewable);
      for (const restriction of [inherited, grant.actionId === "renew" ? undefined : attenuate]) {
        if (restriction?.mode === "resource") {
          requireProof(grant.mode === "resource" && matchesResource(restriction, grant));
        }
      }
    }
    if (block.notAfter !== undefined) {
      requireProof(block.notAfter <= hardExpiry);
      hardExpiry = block.notAfter;
    }
    previous = new Map(block.grants.map((grant) => [grant.actionId, grant]));
  }
  return hardExpiry;
}

export async function attenuate(credential: string, allowlist: readonly Grant[], options: { notAfter?: number } = {}): Promise<string> {
  const { proof, macaroon } = parse(credential);
  requireProof(proof.blocks.length < maxDepth);
  const block = normalizeBlock(crypto.randomUUID(), allowlist, options.notAfter);
  const blocks = [...proof.blocks, block];
  checkRestrictions(proof.root, blocks);
  try {
    const child = await appendMacaroon(macaroon, JSON.stringify(block));
    return serialize(writeMacaroon(child), proof.window);
  } catch {
    throw new DelegationError("invalid delegation credential or restriction");
  }
}

function windowMessage(proof: Pick<Proof, "nonce" | "root" | "blocks">, depth: number, expiresAt: number) {
  return [proof.nonce, proof.root, proof.blocks.slice(0, depth), depth, expiresAt];
}

function macaroonKey(secret: Uint8Array<ArrayBuffer>) {
  return sign(secret, "macaroon-key", null);
}

export async function stampDelegation(proof: Omit<Proof, "window">, secret: Uint8Array<ArrayBuffer>, expiresAt: number): Promise<string> {
  requireProof(integer(expiresAt) <= checkRestrictions(proof.root, proof.blocks));
  const depth = proof.blocks.length;
  const signature = encodeBytes(await sign(secret, "window", windowMessage(proof, depth, expiresAt)));
  return serialize(proof.macaroon, { depth, expiresAt, signature });
}

export async function mintDelegation(root: DelegationRoot, secret: Uint8Array<ArrayBuffer>, expiresAt: number): Promise<string> {
  const normalized = normalizeRoot(root);
  const minted = await mintMacaroon(await macaroonKey(secret), JSON.stringify(normalized));
  const proof = { root: normalized, blocks: [], macaroon: writeMacaroon(minted), nonce: encodeBytes(minted.nonce) };
  return stampDelegation(proof, secret, expiresAt);
}

export async function verifyDelegation(credential: string, audience: string, secret: Uint8Array<ArrayBuffer>, now: number) {
  const { proof, macaroon } = parse(credential);
  const { root, blocks, window } = proof;
  requireProof(root.audience === audience);
  requireProof(await verifyMacaroon(await macaroonKey(secret), macaroon));
  const hardExpiry = checkRestrictions(root, blocks);
  requireProof(now < Math.min(window.expiresAt, hardExpiry));
  requireProof(window.expiresAt <= checkRestrictions(root, blocks.slice(0, window.depth)));
  const key = await hmacKey(secret);
  requireProof(await crypto.subtle.verify("HMAC", key, decodeBytes(window.signature),
    message("window", windowMessage(proof, window.depth, window.expiresAt))));
  const grants = blocks.at(-1)?.grants;
  return { proof, hardExpiry, grants, renewable: root.renewable && (!grants || grants.some((grant) => grant.actionId === "renew")) };
}

export function delegationAudience(credential: string): string {
  return parse(credential).proof.root.audience;
}

export async function projectionSignature(secret: Uint8Array<ArrayBuffer>, audience: string, subjectId: string, at: number) {
  return encodeBytes(await sign(secret, "projection", [audience, subjectId, at]));
}

export async function verifyProjection(secret: Uint8Array<ArrayBuffer>, audience: string, subjectId: string, at: number, mac: string, now: number) {
  requireProof(integer(at) <= now && now - at <= 15);
  requireProof(await crypto.subtle.verify("HMAC", await hmacKey(secret), decodeBytes(signature(mac)),
    message("projection", [text(audience), text(subjectId), at])));
}
