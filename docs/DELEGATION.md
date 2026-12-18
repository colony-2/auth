# Offline credential attenuation

Delegation v1 is an opt-in bearer credential for first-party Auth sign-in and service-account issuance. A holder can pass along fewer permissions without a network call; Auth must be online to renew. Normal JWT issuance, JWT refresh, and JobDB leases do not change.

## Holder API

Request `credentialProfile: "delegation-v1"` with the usual audience and credentials on `POST /auth/login` or `POST /service-accounts/{id}/tokens`. Use the resulting `accessToken` as a bearer. Import the holder API from this repository's private TypeScript package; the entry point runs in TypeScript-aware tooling or a bundler and is not a public npm distribution.

```ts
import { attenuate } from "authz-worker/delegation";

const child = await attenuate(parentAccessToken, [
  {
    actionId: "readReport",
    mode: "resource",
    resourceScopeId: "org-blue",
    resourceType: "Report",
    resourceId: "r-17",
  },
  { actionId: "renew", mode: "keep" },
]);
```

`{ actionId, mode: "keep" }` retains an action under the originating principal's current policy. For an existing path action this keeps only what the service's namespace, anchor, and path-grant rules allow; there is no new path selector or prefix grant. `attenuate` can be omitted, kept, or limited to an exact object. When exact, the next holder may only pass actions and attenuation restricted to that same object, plus `renew` if retained. The options object can set `notAfter` in Unix seconds, an earlier hard deadline distinct from the current access-window expiry. Omitted actions or lifecycle permissions cannot be restored by a later holder. An offline call does not establish that an operation will be allowed; the trusted verifier still checks the complete proof and current policy.

To renew, send the still-valid child bearer to `POST /auth/delegations/renew` with no body. The response is a replacement bearer for the same proof. It works even if an intermediate holder's access window has since expired. The originating session must still be active, `renew` must be permitted at the root and retained by every handoff, and the current service must still enable renewal. A user receives the usual refresh token at sign-in; ordinary refresh returns a JWT and does not extend the delegation session. Logout on that refresh lineage ends delegation renewal. The origin can also invalidate exactly its `originSessionId` at `DELETE /auth/delegations/sessions/{id}`, authenticated with its ordinary access token, not a child bearer. Ending the session does not revoke an already-signed window.

## Service setup

1. Publish a service configuration with a `delegation` section and use new revisions for changes. List eligible compiled operation IDs. These must be single objects with an explicit canonical `resourceScopeId` extractor or existing path operations. Do not register administration, collections, scope-only or bulk operations. Use stable action IDs; changes to the descriptor or action registry require a new root. The owning scope is not the request's authorization scope. Extract it from the same canonical route or trusted resource resolution that the backend uses; never let a caller supply an unrelated owner. Isolate the backend from requests that bypass this route.
2. Publish explicit Cedar permits for `Action::"attenuate"` in this section. The verifier evaluates them separately against the actual target; a wildcard permit in ordinary data policy cannot grant `attenuate`. Enable the service's root renewal ceiling explicitly. A policy and registry do not confer data access: that still comes from the root's live authorization inputs.
3. Apply migration `0006_delegation_sessions.sql`. The Auth Worker reads active policy from `POLICY_BUCKET` and takes a secret `DELEGATION_KEYS` JSON object keyed by enabled audience. Use a distinct random 32-byte base64url secret per audience, also configured as `DELEGATION_KEY` on that trusted gateway. Bind the Auth Worker as `AUTHN` for the current principal projection. For an embedded Worker use `delegationKey` and `delegationAuthn` with `withAuthorization`. The symmetric key confers issuer trust for that audience; never distribute it to a holder, untrusted service, or browser. The protected backend receives the authorization decision, not the delegation bearer. Changing the key invalidates existing proofs for that audience.

```yaml
delegation:
  operations: [getReport]
  policy: |
    permit(principal == Principal::"report-reader", action == Action::"attenuate", resource is Report)
    when { resource.scope_id == "org-blue" };
  renewable: true
  window:
    defaultSeconds: 300
    groups:
      - { id: auditors, seconds: 600 }
      - { id: limited-access, seconds: 60 }
    principals:
      - { id: report-reader, seconds: 45 }
```

For the Management OpenAPI importer, set `x-authz-resource-scope-id-param` on each delegable object operation to the name of its canonical owning-scope path parameter (for example, `orgId` on `/orgs/{orgId}/reports/{reportId}`). Set `x-authz-resource-id-param` separately when the object ID is a different parameter. The owner must be a non-greedy route capture; there is no fallback to the authorization scope for delegation. Keep the extension in the OpenAPI document so imports reproduce the mapping. If the owning scope is not a route parameter, use a trusted compiled descriptor instead. For path operations, `x-authz-path-start-param` can capture the complete suffix beginning at an anchor parameter, such as `projectId/files/...`, rather than only the greedy file suffix. `x-authz-resource-id` sets a literal resource ID where no capture is appropriate.

For each signed window, Auth uses the current principal override if present, otherwise the shortest matching group limit, otherwise the default. Then it caps expiry by the originating session, the fixed family lifetime (the ordinary configured access-token lifetime at first issuance), and all inherited `notAfter` values. Earlier windows are not rewritten. Verification reads live service policy and principal authorization inputs but does not look up the originating session. Issuance and renewal use the authoritative inputs and fail closed if they cannot be resolved.

## Proof and verification

The holder and trusted Workers share `src/delegation/macaroon.ts` for first-party minting, reading, offline append, and cryptographic verification. It uses the standard macaroon HMAC-SHA256 key derivation, identifier signature, and first-party caveat construction, with the runtime's Web Crypto operations and the existing `jose` base64url utility. The inner proof uses a canonical subset of macaroon v2 JSON (`i64` identifier, `c` containing only `i` caveat fields, and `s64` signature). It does not accept third-party caveats, discharges, or alternate encodings. The tests verify an independent vector generated by `macaroon@3.0.4`; that package is not an Auth dependency. The holder can append a restriction in Node with TypeScript support or in a Worker without contacting Auth. No Go, generated WASM, Node compatibility flag, or issuer key is needed by the holder.

Auth's proof layer still interprets and enforces the canonical root and restriction blocks. Each block has a fresh identifier so independently derived children with identical grants are distinct proofs. The independently signed window binds the random macaroon identifier and the exact canonical prefix; renewal replaces the signed window, not the macaroon. Limits remain eight restriction blocks, 32 grants per block, and a 12,000-character bearer.

The Auth envelope is now `c2d2.<macaroon>.<window>`. It rejects unshipped `c2d1` credentials; get a fresh root to use the new format. It is not a JobDB credential. Existing ordinary JWTs and refresh credentials are unchanged.

`node scripts/test-reports-delegation.mjs` runs the independent Worker fixture without Workspace. `npm run demo:test` exercises the Workspace example through the same holder and trusted interfaces. Clock-controlled tests under `tests/authn` cover policy precedence, immutable windows, and inherited deadlines.
