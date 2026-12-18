import type { ActionCatalogEntry, CompiledAuthDescriptor, CompiledAuthOperation, ServiceGlobalConfig } from "../lib";
import { delegationDigest, type Grant } from "./proof";

interface DurationOverride { id: string; seconds: number }

export interface DelegationPolicy {
  operations: string[];
  policy: string;
  renewable: boolean;
  window: {
    defaultSeconds: number;
    groups?: DurationOverride[];
    principals?: DurationOverride[];
  };
}

type ServiceDescriptor = Pick<ServiceGlobalConfig, "authDescriptor" | "actionCatalog" | "delegation">;

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256;
}

function duration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 2 ** 31 - 1;
}

function validateOverrides(overrides: DurationOverride[] | undefined) {
  if (overrides === undefined) return;
  if (!Array.isArray(overrides)) throw new Error("delegation duration overrides must be an array");
  const seen = new Set<string>();
  for (const entry of overrides) {
    if (!entry || !identifier(entry.id) || !duration(entry.seconds) || seen.has(entry.id)) {
      throw new Error("invalid or duplicate delegation duration override");
    }
    seen.add(entry.id);
  }
}

function semantics(operation: CompiledAuthOperation, catalog: Record<string, ActionCatalogEntry>) {
  const actionId = operation.actionId ?? operation.operationId;
  const entry = Object.hasOwn(catalog, actionId) ? catalog[actionId] : undefined;
  const targetKind = entry?.targetKind ?? operation.targetKind ??
    (operation.pathSpace || operation.pathResource || operation.resourceType === "PathObject" ? "path" : "resource");
  return { actionId, targetKind, resourceType: operation.resourceType };
}

export function delegationOperations(config: ServiceDescriptor) {
  const profile = config.delegation;
  if (profile === undefined) return undefined;
  if (!profile || !Array.isArray(profile.operations) || !profile.operations.length ||
      typeof profile.policy !== "string" || typeof profile.renewable !== "boolean" || !duration(profile.window?.defaultSeconds)) {
    throw new Error("delegation requires operations, a Cedar policy, a renewal ceiling and a positive defaultSeconds");
  }
  validateOverrides(profile.window.groups);
  validateOverrides(profile.window.principals);
  const operations = new Map<string, ReturnType<typeof semantics>>();
  for (const id of profile.operations) {
    const matches = config.authDescriptor.operations.filter((operation) => operation.operationId === id);
    if (!identifier(id) || operations.has(id) || matches.length !== 1) throw new Error("invalid or duplicate delegation operation");
    const operation = matches[0]!;
    const resolved = semantics(operation, config.actionCatalog ?? {});
    if (!identifier(resolved.actionId) || !identifier(resolved.resourceType) ||
        ["renew", "attenuate"].includes(resolved.actionId) || !["resource", "path"].includes(resolved.targetKind) ||
        (resolved.targetKind === "resource" && !operation.resourceScopeId) ||
        operation.resourceAttributes?.scope_id || operation.resourceAttributes?.scope_type ||
        (resolved.targetKind === "path") !== !!(operation.pathSpace ?? operation.pathResource)) {
      throw new Error("delegation operations must resolve to an object with an explicit owner or an existing path action");
    }
    operations.set(id, resolved);
  }
  return operations;
}

export function checkRegisteredGrants(grants: Grant[], operations: NonNullable<ReturnType<typeof delegationOperations>>) {
  const registered = [...operations.values()];
  return grants.every((grant) => grant.actionId === "renew" || registered.some((operation) =>
    (grant.actionId === "attenuate" || operation.actionId === grant.actionId) &&
    (grant.mode === "keep" || (operation.targetKind === "resource" && operation.resourceType === grant.resourceType))));
}

export async function delegationRegistry(config: ServiceDescriptor): Promise<string> {
  return delegationDigest([config.authDescriptor, config.actionCatalog ?? {}, [...config.delegation!.operations].sort()]);
}

export function windowSeconds(policy: DelegationPolicy["window"], subjectId: string, groups: ReadonlySet<string>): number {
  return policy.principals?.find((entry) => entry.id === subjectId)?.seconds ??
    policy.groups?.reduce<number | undefined>((minimum, entry) => groups.has(entry.id)
      ? Math.min(minimum ?? entry.seconds, entry.seconds) : minimum, undefined) ?? policy.defaultSeconds;
}

export async function loadDelegationService(bucket: R2Bucket, audience: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(audience)) throw new Error("invalid delegation audience");
  const base = `authz/${audience}/service`;
  const manifest = await bucket.get(`${base}/manifest.json`);
  if (!manifest) throw new Error("delegation service manifest unavailable");
  const { service, activeVersion } = await manifest.json<{ service: string; activeVersion: string }>();
  if (service !== audience || !identifier(activeVersion)) throw new Error("invalid delegation service manifest");
  const object = await bucket.get(`${base}/${activeVersion}/config.json`);
  if (!object) throw new Error("delegation service policy unavailable");
  const config = await object.json<ServiceGlobalConfig>();
  if (config.version !== activeVersion) throw new Error("delegation service revision mismatch");
  return config;
}
