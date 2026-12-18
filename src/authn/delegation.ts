import type { ServiceGlobalConfig } from "../lib";
import { checkRegisteredGrants, delegationOperations, delegationRegistry, windowSeconds } from "../delegation/policy";
import { delegationAudience, DelegationError, mintDelegation, stampDelegation, verifyDelegation, verifyProjection } from "../delegation/proof";
import { buildCompactScopeClaims } from "./claims";
import type { AuthnRepository } from "./repository";
import type { AuthnConfig, TokenPair } from "./types";

export interface DelegationSource {
  key(audience: string): Uint8Array<ArrayBuffer> | undefined;
  policy(audience: string): Promise<ServiceGlobalConfig>;
}

export class DelegationLifecycle {
  constructor(
    private readonly repository: AuthnRepository,
    private readonly config: AuthnConfig,
    private readonly source: DelegationSource,
    private readonly now: () => number,
  ) {}

  private seconds() { return Math.floor(this.now() / 1000); }

  private key(audience: string) {
    const secret = this.config.allowedAudiences.includes(audience) && this.source.key(audience);
    if (!secret) throw new DelegationError("delegation is not enabled for this audience");
    return secret;
  }

  private async currentEntitlements(subjectId: string, audience: string) {
    const subject = await this.repository.getSubject(subjectId);
    if (subject?.status !== "active") throw new DelegationError("originating principal is not active");
    return this.repository.entitlementsFor(subjectId, audience, true);
  }

  async issue(subjectId: string, audience: string, sessionDeadline?: number): Promise<TokenPair> {
    const secret = this.key(audience);
    const service = await this.source.policy(audience);
    if (!delegationOperations(service)) throw new DelegationError("delegation is not enabled for this service");
    const entitlements = await this.currentEntitlements(subjectId, audience);
    const duration = windowSeconds(service.delegation!.window, subjectId, new Set(entitlements.flatMap((entry) => entry.groupIds)));
    const registry = await delegationRegistry(service);
    const now = this.seconds();
    const session = { sessionId: crypto.randomUUID(), subjectId, audience,
      expiresAt: Math.min(now + this.config.refreshTokenSeconds, sessionDeadline ?? Infinity) };
    const root = { audience, subjectId, sessionId: session.sessionId, familyId: crypto.randomUUID(),
      registry, expiresAt: now + this.config.accessTokenSeconds, renewable: service.delegation!.renewable };
    const expiry = Math.min(now + duration, session.expiresAt, root.expiresAt);
    if (expiry <= now) throw new DelegationError("origin does not have an active access window");
    const accessToken = await mintDelegation(root, secret, expiry);
    await this.repository.putDelegationSession(session);
    await this.repository.recordAuthEvent(subjectId, "auth.delegation_issue", {
      audience, familyId: root.familyId, sessionId: session.sessionId, revision: service.version, duration, expiresAt: expiry,
    });
    return { accessToken, tokenType: "Bearer", expiresIn: expiry - now, originSessionId: session.sessionId };
  }

  async renew(credential: string): Promise<TokenPair> {
    const audience = delegationAudience(credential);
    const secret = this.key(audience);
    const chain = await verifyDelegation(credential, audience, secret, this.seconds());
    const { root, blocks, window } = chain.proof;
    const { subjectId, sessionId, familyId } = root;
    try {
      if (!chain.renewable) throw new DelegationError("credential did not retain renewal");
      const service = await this.source.policy(audience);
      const operations = delegationOperations(service);
      if (!operations || !service.delegation!.renewable || root.registry !== await delegationRegistry(service) ||
          !blocks.every((block) => checkRegisteredGrants(block.grants, operations))) {
        throw new DelegationError("credential is not renewable under current service policy");
      }
      const entitlements = await this.currentEntitlements(subjectId, audience);
      const duration = windowSeconds(service.delegation!.window, subjectId, new Set(entitlements.flatMap((entry) => entry.groupIds)));
      const session = await this.repository.getDelegationSession(sessionId);
      const now = this.seconds();
      if (!session || session.subjectId !== subjectId || session.audience !== audience || session.revokedAt !== undefined ||
          now >= Math.min(window.expiresAt, chain.hardExpiry, session.expiresAt)) {
        throw new DelegationError("originating session or presented window has ended");
      }
      const expiry = Math.min(now + duration, chain.hardExpiry, session.expiresAt);
      const accessToken = await stampDelegation(chain.proof, secret, expiry);
      await this.repository.recordAuthEvent(subjectId, "auth.delegation_renew", {
        audience, familyId, sessionId, blockId: blocks.at(-1)?.id, depth: blocks.length, revision: service.version, duration, expiresAt: expiry,
      });
      return { accessToken, tokenType: "Bearer", expiresIn: expiry - now };
    } catch (error) {
      console.info(JSON.stringify({ event: "auth.delegation_renew_denied", audience, familyId, sessionId, blockId: blocks.at(-1)?.id }));
      throw error;
    }
  }

  async projection(audience: string, subjectId: string, at: number, mac: string) {
    await verifyProjection(this.key(audience), audience, subjectId, at, mac, this.seconds());
    const entitlements = await this.currentEntitlements(subjectId, audience);
    return { sub: subjectId, azv: 1, azs: buildCompactScopeClaims(entitlements, this.config.maxScopeClaims), suspended: false };
  }
}
