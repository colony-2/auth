import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, chownSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { loopback } from "./auth.mjs";
import { passed } from "./l2-evidence.mjs";
import { openPort } from "./l2-processes.mjs";

export async function query(connectionString, text, values) {
  const client = new pg.Client({ connectionString, ssl: false, connectionTimeoutMillis: 1500, query_timeout: 5000 });
  try {
    await client.connect();
    return (await client.query(text, values)).rows;
  } finally {
    await client.end();
  }
}

export async function connectToDatabase(url, database) {
  const [row] = await query(url, "SELECT current_database() AS database, 1 AS connected");
  return row?.database === database && row.connected === 1;
}

export function poolerVersion(env) {
  try {
    const version = /^PgBouncer (\d+\.\d+\.\d+)\r?$/m.exec(execFileSync("pgbouncer", ["--version"], {
      env, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
    }))?.[1];
    return version === "1.26.1" ? { ...passed(), version } : { status: "setup blocker", reason: "unexpected PgBouncer version" };
  } catch (error) {
    return { status: "setup blocker", reason: error.code === "ENOENT" ? "PgBouncer not on PATH" : "PgBouncer version probe failed" };
  }
}

export async function startPooler({ scratch, env, start, until }, postgres, databases) {
  const port = await openPort();
  const home = join(scratch, "pgbouncer");
  const config = join(home, "pgbouncer.ini");
  const users = join(home, "users");
  mkdirSync(home, { mode: 0o700 });
  const pgUrl = new URL(postgres.url(databases[0]));
  const admin = "l2_pool_admin";
  const adminSecret = randomBytes(32).toString("hex");
  writeFileSync(users, `"${pgUrl.username}" "${pgUrl.password}"\n"${admin}" "${adminSecret}"\n`, { mode: 0o600 });
  writeFileSync(config, [
    "[databases]",
    ...databases.map((db) => `${db} = host=${loopback} port=${pgUrl.port} dbname=${db}`),
    "[pgbouncer]", `listen_addr = ${loopback}`, `listen_port = ${port}`, "unix_socket_dir =",
    "pool_mode = transaction", `auth_file = ${users}`, "auth_type = scram-sha-256", `admin_users = ${admin}`,
    "server_connect_timeout = 3", "query_wait_timeout = 5", "client_login_timeout = 5", "",
  ].join("\n"), { mode: 0o600 });
  const args = [];
  if (process.getuid() === 0) {
    const uid = Number(execFileSync("id", ["-u", "nobody"], { env, encoding: "utf8" }));
    const gid = Number(execFileSync("id", ["-g", "nobody"], { env, encoding: "utf8" }));
    for (const path of [home, config, users]) chownSync(path, uid, gid);
    args.push("-u", "nobody");
  }
  const proc = start("pgbouncer", "pgbouncer", [...args, config], { env: { ...env, HOME: home } });
  const adminUrl = `postgres://${admin}:${adminSecret}@${loopback}:${port}/pgbouncer`;
  await until(proc, async () => (await query(adminUrl, "SHOW VERSION")).length === 1);
  return {
    url(database) {
      const target = new URL(postgres.url(database));
      target.port = String(port);
      return target.href;
    },
    async mode(database) {
      const rows = await query(adminUrl, "SHOW POOLS");
      const matches = rows.filter((row) => row.database === database && row.user === pgUrl.username);
      return matches.length === 1 && matches[0].pool_mode === "transaction";
    },
  };
}

export async function readRows(url, userId, sessionId) {
  const [row] = await query(url, `SELECT
    (SELECT count(*)::int FROM "user" WHERE id = $1) AS users,
    (SELECT count(*)::int FROM "session" WHERE id = $2 OR "userId" = $1) AS sessions,
    (SELECT count(*)::int FROM "session" s JOIN "user" u ON s."userId" = u.id
      WHERE u.id = $1 AND s.id = $2) AS linked`, [userId, sessionId]);
  return row;
}
