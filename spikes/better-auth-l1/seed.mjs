import { randomBytes, randomUUID } from "node:crypto";
import { getMigrations } from "better-auth/db/migration";
import { getCookies } from "better-auth/cookies";
import { serializeSignedCookie } from "better-call";
import pg from "pg";
import { authOptions } from "./auth.mjs";

export async function migrate(options) {
  const { runMigrations } = await getMigrations(options);
  await runMigrations();
}

export async function migrateAndSeed(env) {
  const pool = new pg.Pool({ connectionString: env.FIXTURE_DATABASE, ssl: false });
  try {
    const options = authOptions(pool, env.FIXTURE_ORIGIN, env.FIXTURE_SECRET);
    await migrate(options);
    const userId = randomUUID();
    const sessionId = randomUUID();
    const name = `Seed ${randomUUID()}`;
    const token = randomBytes(32).toString("hex");
    await pool.query(`INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
                       VALUES ($1, $2, $3, true, now(), now())`, [userId, name, `${userId}@fixture.invalid`]);
    await pool.query(`INSERT INTO "session" (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
                       VALUES ($1, $2, $3, now() + interval '1 hour', now(), now())`, [sessionId, token, userId]);
    const cookie = await serializeSignedCookie(getCookies(options).sessionToken.name, token, options.secret);
    return { cookie, userId, sessionId, name };
  } finally {
    await pool.end();
  }
}
