import { withAuthorization, type AuthzProxyEnv } from "../../../src/lib";

export default withAuthorization<AuthzProxyEnv>(
  async (request, _env, _context, decision) => Response.json({
    resource: decision?.resource,
    bearerForwarded: request.headers.has("authorization"),
    spoofedHeaderForwarded: request.headers.has("x-authz-untrusted"),
  }),
  { runtime: ({ env }) => ({
    policyBucket: env.POLICY_BUCKET,
    serviceIdentifier: env.SERVICE_IDENTIFIER,
    jwksUrl: env.JWKS_URL,
    jwtIssuer: env.JWT_ISSUER,
    delegationKey: env.DELEGATION_KEY,
    delegationAuthn: env.AUTHN,
    scopeResolution: [{ type: "header", header: "x-scope-id", pattern: "^(?<scopeId>reports-shared)$" }],
  }) },
);
