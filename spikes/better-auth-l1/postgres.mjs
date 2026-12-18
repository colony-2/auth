import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, cpSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import pg from "pg";
import { loopback } from "./auth.mjs";

export async function startPostgres({ scratch, port, env, start, until,
  databases = ["l1_node", "l1_worker"], settings = [] }) {
  if (!databases.every((name) => /^[a-z0-9_]+$/.test(name))) throw new Error("Invalid fixture database name");
  if (process.platform !== "linux" || !["arm64", "x64"].includes(process.arch)) {
    throw new Error("The locked Postgres distribution requires Linux x64 or arm64");
  }
  const { postgres } = await import(`@embedded-postgres/linux-${process.arch}`);
  const native = dirname(dirname(postgres));
  const password = randomBytes(32).toString("hex");
  const passwordFile = join(scratch, "pg", "password");
  const dataDir = join(scratch, "pg", "data");
  const identity = {};
  let bin = dirname(postgres);
  mkdirSync(dirname(dataDir), { mode: 0o700 });
  writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });
  if (process.getuid() === 0) {
    const uid = Number(execFileSync("id", ["-u", "nobody"], { env, encoding: "utf8" }));
    const gid = Number(execFileSync("id", ["-g", "nobody"], { env, encoding: "utf8" }));
    Object.assign(identity, { uid, gid });
    chmodSync(scratch, 0o711);
    chownSync(dirname(dataDir), uid, gid);
    chownSync(passwordFile, uid, gid);
    const copy = join(scratch, "pg-native");
    cpSync(native, copy, { recursive: true, verbatimSymlinks: true });
    chmodSync(copy, statSync(copy).mode | 0o055);
    bin = join(copy, "bin");
  }
  const options = { ...identity, env: { ...env, HOME: dirname(dataDir), LC_ALL: "C" } };
  const cli = (executable, args) => execFileSync(join(bin, executable), args, {
    ...options, encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"],
  });
  const version = cli("postgres", ["--version"]).trim();
  cli("initdb", ["-D", dataDir, "-U", "l1_fixture", "--pwfile", passwordFile,
    "--auth=scram-sha-256", "--no-locale", "--encoding=UTF8", "--no-sync"]);
  unlinkSync(passwordFile);
  const server = start("postgres", join(bin, "postgres"), ["-D", dataDir, "-h", loopback,
    "-p", String(port), "-c", "unix_socket_directories=", "-c", "fsync=off", ...settings], options);
  const url = (database) => `postgres://l1_fixture:${password}@${loopback}:${port}/${database}`;
  const admin = new pg.Pool({ connectionString: url("postgres"), ssl: false, connectionTimeoutMillis: 1000 });
  try {
    await until(server, async () => {
      await admin.query("SELECT 1");
      return true;
    });
    for (const database of databases) await admin.query(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }
  return { version, url, server };
}
