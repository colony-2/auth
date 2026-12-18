import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { loopback, sessionPath } from "./auth.mjs";
import { startPostgres } from "./postgres.mjs";
import { migrateAndSeed } from "./seed.mjs";

const cwd = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "better-auth-l1-run-"));
const output = process.env.L1_OUT ? resolve(process.env.L1_OUT) : mkdtempSync(join(tmpdir(), "better-auth-l1-evidence-"));
const wrangler = join(cwd, "node_modules/.bin/wrangler");
const config = ["--config", join(cwd, "wrangler.jsonc")];
const pluginIds = ["passkey", "sso", "scim", "jwt"];
const limitKiB = 64 * 1024;
const limitBytes = limitKiB * 1024;
const limitSource = "https://developers.cloudflare.com/workers/platform/limits/#worker-size";
const processes = [];
const env = {
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(scratch, "home"), CI: "true", NO_COLOR: "1",
  WRANGLER_SEND_METRICS: "false", WRANGLER_LOG: "log", WRANGLER_INSTALL_SKILLS: "false", WRANGLER_HIDE_BANNER: "true",
};
mkdirSync(env.HOME, { mode: 0o700 });
mkdirSync(output, { recursive: true, mode: 0o700 });
const emptyEnv = join(scratch, "empty.env");
const bundle = join(scratch, "fixture.bundle");
const profile = join(scratch, "worker-startup.cpuprofile");
writeFileSync(emptyEnv, "", { mode: 0o600 });

const result = {
  command: "cd spikes/better-auth-l1 && npm ci --include=dev --no-audit --no-fund && npm run check",
  fixtureSha256: createHash("sha256").update(JSON.stringify(readdirSync(cwd, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".")).map(({ name }) => name).sort()
    .map((name) => [name, createHash("sha256").update(readFileSync(join(cwd, name))).digest("hex")]))).digest("hex"),
  versions: {},
  hosts: Object.fromEntries(["node", "worker"].map((host) => [host, {
    database: `l1_${host}`, boot: "not run", withCookie: { status: "not run" }, withoutCookie: { status: "not run" },
  }])),
  dryRun: { status: "not run", limitBytes, limitKiB, limitSource },
  startup: { status: "not run", scope: "local workerd only" },
};

function start(label, executable, args, options = {}) {
  const path = join(scratch, `${label}.log`);
  const fd = openSync(path, "w", 0o600);
  const child = spawn(executable, args, { cwd, env, ...options, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  const proc = { child, path, exited: false };
  proc.done = new Promise((resolve) => {
    child.once("error", (error) => { proc.exited = true; resolve(error.code); });
    child.once("exit", (code, signal) => { proc.exited = true; resolve(code ?? signal); });
  });
  processes.push(proc);
  return proc;
}

async function stop(proc) {
  if (proc.exited) return;
  proc.child.kill();
  await Promise.race([proc.done, delay(4000, null, { ref: false })]);
  if (!proc.exited) proc.child.kill("SIGKILL");
  await proc.done;
}

async function until(proc, check) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !proc.exited) {
    if (await Promise.resolve().then(check).catch(() => false)) return;
    await delay(150);
  }
  throw new Error(proc.exited ? `process exited (${await proc.done})` : "readiness timed out");
}

async function openPort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once("error", reject).listen(0, loopback, resolve));
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

function run(executable, args) {
  const { status, stdout, stderr, error, signal } = spawnSync(executable, args, {
    cwd, env, encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "pipe"],
  });
  return { exit: status ?? error?.code ?? signal, log: `${stdout ?? ""}${stderr ?? ""}` };
}

async function uploadModuleBytes() {
  const content = readFileSync(bundle);
  const end = content.indexOf("\r\n");
  const boundary = content.subarray(0, end).toString().match(/^--([0-9A-Za-z-]+)$/)?.[1];
  if (!boundary) throw new Error("Missing multipart boundary");
  const parts = await new Response(content, {
    headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
  }).formData();
  const { main_module: main } = JSON.parse(parts.get("metadata"));
  if (!(parts.get(main) instanceof File)) throw new Error("Missing Worker entry module");
  return [...parts.values()].reduce((sum, part) => sum + (part instanceof File ? part.size : 0), 0);
}

async function probe(host, postgres) {
  const evidence = result.hosts[host];
  const port = await openPort();
  const origin = `http://${loopback}:${port}`;
  const binding = {
    FIXTURE_ORIGIN: origin,
    FIXTURE_DATABASE: postgres.url(evidence.database),
    FIXTURE_SECRET: randomBytes(32).toString("hex"),
  };
  let seed;
  try {
    seed = await migrateAndSeed(binding);
    evidence.schemaAndSeed = "passed";
  } catch (error) {
    evidence.schemaAndSeed = "failed";
    evidence.error = error.code ?? error.name;
    return;
  }
  const vars = join(scratch, "worker.env");
  let proc;
  if (host === "worker") {
    writeFileSync(vars, Object.entries(binding).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
    proc = start(host, wrangler, ["dev", ...config, "--env-file", vars, "--local", "--ip", loopback,
      "--port", String(port), "--inspector-ip", loopback, "--inspector-port", "0", "--persist-to", join(scratch, "worker-state"),
      "--show-interactive-dev-session=false"]);
  } else {
    proc = start(host, process.execPath, ["node.mjs"], { env: { ...env, ...binding } });
  }
  const request = (path, headers) => fetch(`${origin}${path}`, { headers, redirect: "error", signal: AbortSignal.timeout(4000) });
  try {
    await until(proc, async () => {
      const response = await request("/ready");
      evidence.bootHttpStatus = response.status;
      if (!response.ok) return false;
      const readiness = await response.json();
      if (JSON.stringify(readiness.plugins) !== JSON.stringify(pluginIds) ||
          readiness.cookieCacheEnabled !== false || readiness.secondaryStorageEnabled !== false) return false;
      Object.assign(evidence, readiness);
      return true;
    });
    evidence.boot = "passed";
  } catch (error) {
    evidence.boot = "failed";
    evidence.bootError = error.message;
    await stop(proc);
    return;
  }
  try {
    for (const [key, headers] of [["withCookie", { Cookie: seed.cookie }], ["withoutCookie", undefined]]) {
      const check = evidence[key];
      try {
        const response = await request(sessionPath, headers);
        check.httpStatus = response.status;
        const value = await response.json();
        if (key === "withCookie") {
          check.matchedSeededUserAndSession = value?.user?.id === seed.userId && value.user.name === seed.name &&
            value.session?.id === seed.sessionId && value.session.userId === seed.userId;
          check.status = response.status === 200 && check.matchedSeededUserAndSession ? "passed" : "failed";
        } else {
          check.noSession = value === null;
          check.status = response.status === 200 && check.noSession ? "passed" : "failed";
        }
      } catch (error) {
        check.status = "failed";
        check.error = error.name;
      }
    }
  } finally {
    await stop(proc);
  }
}

try {
  const lock = JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8"));
  result.versions = {
    node: process.version,
    npm: run("npm", ["--version"]).log.trim(),
    workerd: run(join(cwd, "node_modules/.bin/workerd"), ["--version"]).log.trim(),
    ...Object.fromEntries(["wrangler", "better-auth", "@better-auth/passkey", "@better-auth/sso", "@better-auth/scim", "pg"]
      .map((name) => [name, lock.packages[`node_modules/${name}`].version])),
  };
  const dry = run(wrangler, ["deploy", "--dry-run", ...config, "--env-file", emptyEnv, "--outfile", bundle]);
  const redactPaths = (text) => text.replaceAll(scratch, "[scratch]").replaceAll(cwd, "[fixture]");
  writeFileSync(join(output, "better-auth-l1-dry-run.txt"), redactPaths(dry.log));
  const size = dry.log.match(/Total Upload: ([\d.]+) KiB \/ gzip: ([\d.]+) KiB/);
  if (size) Object.assign(result.dryRun, { uncompressedKiB: Number(size[1]), gzipKiB: Number(size[2]) });
  result.dryRun.exit = dry.exit;
  if (existsSync(bundle)) {
    try {
      result.dryRun.uncompressedBytes = await uploadModuleBytes();
      result.dryRun.fits = result.dryRun.uncompressedBytes <= limitBytes;
    } catch (error) {
      result.dryRun.sizeError = error.message;
    }
  }
  result.dryRun.status = dry.exit === 0 && result.dryRun.fits && size &&
    (result.dryRun.uncompressedBytes / 1024).toFixed(2) === size[1] ? "passed" : "failed";
  if (existsSync(bundle)) {
    const startup = run(wrangler, ["check", "startup", ...config, "--env-file", emptyEnv, "--worker", bundle, "--outfile", profile]);
    writeFileSync(join(output, "better-auth-l1-startup.txt"), redactPaths(startup.log));
    if (existsSync(profile)) writeFileSync(join(output, "better-auth-l1-startup.cpuprofile"),
      redactPaths(readFileSync(profile, "utf8")));
    result.startup.exit = startup.exit;
    result.startup.status = startup.exit === 0 && existsSync(profile) ? "passed" : "failed";
  } else {
    result.startup.reason = "No prebuilt bundle from dry-run";
  }

  try {
    const postgres = await startPostgres({ scratch, env, port: await openPort(), start, until });
    result.versions.postgres = postgres.version;
    for (const host of ["node", "worker"]) await probe(host, postgres);
  } catch (error) {
    result.fixtureError = error.code ?? error.name;
  }
} finally {
  for (const proc of processes.reverse()) await stop(proc);
  rmSync(scratch, { recursive: true, force: true });
  result.status = !result.fixtureError && result.dryRun.status === "passed" && result.startup.status === "passed" &&
    Object.values(result.hosts).every(({ boot, withCookie, withoutCookie }) =>
      boot === "passed" && withCookie.status === "passed" && withoutCookie.status === "passed") ? "passed" : "incomplete or failed";
  const json = `${JSON.stringify(result, null, 2)}\n`;
  writeFileSync(join(output, "better-auth-l1-results.json"), json);
  process.stdout.write(json);
  console.log(`Evidence: ${output}`);
  if (result.status !== "passed") process.exitCode = 1;
}
