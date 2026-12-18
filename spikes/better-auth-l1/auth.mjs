import { passkey } from "@better-auth/passkey";
import { scim } from "@better-auth/scim";
import { sso } from "@better-auth/sso";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import pg from "pg";

export const loopback = "127.0.0.1";
export const sessionPath = "/api/auth/get-session";

export function authOptions(database, baseURL, secret) {
  return {
    database,
    baseURL,
    secret,
    session: { cookieCache: { enabled: false }, disableSessionRefresh: true },
    plugins: [
      passkey({ rpID: loopback, rpName: "L1 fixture", origin: baseURL }),
      sso(),
      scim({ connections: [], authentication: { verifyBearerToken: async () => null } }),
      jwt(),
    ],
    logger: { disabled: true },
  };
}

export function fixturePool(connectionString, databaseName) {
  const database = new URL(connectionString);
  if (database.protocol !== "postgres:" || database.hostname !== loopback ||
      database.pathname !== `/${databaseName}` || !database.port || database.search || database.hash) {
    throw new Error("Fixture requires its own loopback Postgres database");
  }
  return new pg.Pool({ connectionString: database.href, ssl: false, max: 1, connectionTimeoutMillis: 3000 });
}

export async function serve(request, env, databaseName) {
  const url = new URL(request.url);
  if (request.method !== "GET" || url.hostname !== loopback || url.origin !== env.FIXTURE_ORIGIN ||
      (url.pathname !== "/ready" && url.pathname !== sessionPath)) {
    return new Response(null, { status: 404 });
  }
  const pool = fixturePool(env.FIXTURE_DATABASE, databaseName);
  try {
    const auth = betterAuth(authOptions(pool, env.FIXTURE_ORIGIN, env.FIXTURE_SECRET));
    if (url.pathname === "/ready") {
      const context = await auth.$context;
      return Response.json({
        plugins: context.options.plugins.map(({ id }) => id),
        cookieCacheEnabled: context.options.session.cookieCache.enabled,
        secondaryStorageEnabled: Boolean(context.secondaryStorage),
      });
    }
    return await auth.handler(request);
  } finally {
    await pool.end();
  }
}
