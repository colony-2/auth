import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { authOptions, fixturePool, loopback } from "./auth.mjs";
import { attempts, boundaries, casePassed, cases, matrixPassed, notRun, passed, persistence, writeResult } from "./l2-evidence.mjs";
import { connectToDatabase, poolerVersion, readRows, startPooler } from "./l2-database.mjs";
import { openPort, processTools, stop } from "./l2-processes.mjs";
import { startPostgres } from "./postgres.mjs";
import { migrate } from "./seed.mjs";

const fixture = dirname(fileURLToPath(import.meta.url));
const output = process.env.L2_OUT ? resolve(process.env.L2_OUT) : mkdtempSync(join(tmpdir(), "better-auth-l2-evidence-"));
mkdirSync(output, { recursive: true, mode: 0o700 });
const scratch = mkdtempSync(join(tmpdir(), "better-auth-l2-run-"));
const env = {
  PATH: process.env.PATH, HOME: join(scratch, "home"), CI: "true", NO_COLOR: "1",
  WRANGLER_SEND_METRICS: "false", WRANGLER_LOG: "log", WRANGLER_INSTALL_SKILLS: "false", WRANGLER_HIDE_BANNER: "true",
};
const abort = new AbortController();
const interrupt = () => abort.abort();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, interrupt);
const processes = processTools(scratch, env, abort.signal);
const blocker = (reason) => ({ status: "setup blocker", reason });
const behaviorFailure = (reason) => ({ status: "behavior failure", reason });
const cleanupFailed = () => ({ status: "cleanup failure" });
const state = (pooled) => pooled ? notRun() : { status: "not applicable" };
const caseKey = ({ runtime, route }) => `${runtime}/${route}`;
const setupState = (pooled) => ({
  postgres: notRun(), directConnectivity: notRun(), schema: notRun(), adapterReady: notRun(),
  package: state(pooled), pooler: state(pooled), pooledConnectivity: state(pooled), poolMode: state(pooled),
});
const attemptState = () => ({ baseline: notRun(), write: notRun(), boundaries: notRun(), persistence: notRun() });
const result = {
  fixtureSha256: null,
  versions: { node: process.version },
  cases: Object.fromEntries(cases.map((entry) => [caseKey(entry), {
    setup: setupState(entry.route === "pooled"), commit: attemptState(), rollback: attemptState(), cleanup: notRun(),
  }])),
  cleanup: notRun(),
};

function metadata() {
  result.fixtureSha256 = createHash("sha256").update(JSON.stringify(readdirSync(fixture, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".")).map(({ name }) => name).sort()
    .map((name) => [name, createHash("sha256").update(readFileSync(join(fixture, name))).digest("hex")]))).digest("hex");
  const lock = JSON.parse(readFileSync(join(fixture, "package-lock.json"), "utf8"));
  for (const name of ["better-auth", "wrangler", "pg"]) {
    const version = lock.packages[`node_modules/${name}`]?.version;
    if (/^\d+\.\d+\.\d+$/.test(version)) result.versions[name] = version;
  }
  const version = execFileSync(join(fixture, "node_modules/.bin/workerd"), ["--version"], {
    env, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
  }).split(/\r?\n/, 1)[0];
  if (!/^workerd \d{4}-\d{2}-\d{2}$/.test(version)) throw new Error("Unexpected workerd version format");
  result.versions.workerd = version.slice(8);
}

async function setup(stages, name, reason, check) {
  if (abort.signal.aborted) return false;
  try {
    if (await check()) {
      stages[name] = passed();
      return true;
    }
  } catch {}
  stages[name] = blocker(reason);
  return false;
}

function startHost(runtime, name, binding, port) {
  if (runtime === "node") return processes.start(name, process.execPath,
    [join(fixture, "transactions-node.mjs")], { env: { ...env, ...binding } });
  const home = join(scratch, name);
  mkdirSync(home, { mode: 0o700 });
  const config = join(home, "wrangler.jsonc");
  const configOptions = JSON.parse(readFileSync(join(fixture, "wrangler.jsonc"), "utf8"));
  writeFileSync(config, JSON.stringify({ ...configOptions, name: "better-auth-l2-local-only",
    main: join(fixture, "transactions-worker.mjs"), }), { mode: 0o600 });
  const vars = join(home, "bindings.env");
  writeFileSync(vars, Object.entries(binding).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
  return processes.start(name, join(fixture, "node_modules/.bin/wrangler"), [
    "dev", "--config", config, "--env-file", vars, "--local", "--ip", loopback, "--port", String(port),
    "--inspector-ip", loopback, "--inspector-port", "0", "--persist-to", join(home, "state"),
    "--show-interactive-dev-session=false",
  ], { cwd: home });
}

async function checkAttempt(attempt, evidence, database, directUrl, postgresLog, request) {
  const userId = randomUUID();
  const sessionId = randomUUID();
  const counts = async () => readRows(directUrl, userId, sessionId);
  try {
    evidence.baseline = persistence(await counts(), 0);
  } catch {
    evidence.baseline = blocker("independent baseline SQL failed");
  }
  if (evidence.baseline.status !== "passed" || abort.signal.aborted) return;

  let offset;
  try {
    offset = readFileSync(postgresLog).length;
  } catch {
    evidence.boundaries = blocker("could not start Postgres observation window");
    return;
  }
  try {
    const response = await request(`/${attempt}`, "POST", {
      "x-fixture-user": userId, "x-fixture-session": sessionId, "x-fixture-session-token": randomBytes(32).toString("hex"),
    });
    evidence.write = writeResult(response.status, await response.json().catch(() => null), attempt);
  } catch {
    evidence.write = behaviorFailure("write request failed or did not complete");
  }
  try {
    evidence.boundaries = boundaries(readFileSync(postgresLog).subarray(offset).toString(), database, attempt);
  } catch {
    evidence.boundaries = behaviorFailure("could not read Postgres observation window");
  }
  try {
    evidence.persistence = persistence(await counts(), attempt === "commit" ? 1 : 0);
  } catch {
    evidence.persistence = behaviorFailure("independent result SQL failed");
  }
}

async function checkCase(entry, postgres, pooler) {
  const { runtime, route, database } = entry;
  const evidence = result.cases[caseKey(entry)];
  const stages = evidence.setup;
  const directUrl = postgres.url(database);
  let host;
  try {
    if (!await setup(stages, "directConnectivity", "direct SQL connectivity check failed", () =>
      connectToDatabase(directUrl, database))) return;
    const port = await openPort();
    const origin = `http://${loopback}:${port}`;
    const secret = randomBytes(32).toString("hex");
    if (!await setup(stages, "schema", "fixture migration failed", async () => {
      const pool = fixturePool(directUrl, database);
      try {
        await migrate(authOptions(pool, origin, secret));
        return true;
      } finally {
        await pool.end();
      }
    })) return;
    let endpoint = directUrl;
    if (route === "pooled") {
      if (!pooler) return;
      endpoint = pooler.url(database);
      if (!await setup(stages, "pooledConnectivity", "pooled SQL connectivity check failed", () =>
        connectToDatabase(endpoint, database))) return;
      if (!await setup(stages, "poolMode", "SHOW POOLS did not confirm transaction mode", () => pooler.mode(database))) return;
      stages.poolMode.effective = "transaction";
    }
    const binding = { FIXTURE_ORIGIN: origin, FIXTURE_SECRET: secret, FIXTURE_DATABASE: endpoint,
      FIXTURE_DATABASE_NAME: database, FIXTURE_TOKEN: randomBytes(32).toString("hex") };
    const request = (path, method = "GET", headers = {}) => fetch(`${origin}${path}`, {
      method, headers: { ...headers, "x-fixture-token": binding.FIXTURE_TOKEN }, redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(method === "GET" ? 2000 : 12000), abort.signal]),
    });
    if (!await setup(stages, "adapterReady", "local runtime or adapter readiness failed", async () => {
      host = startHost(runtime, database, binding, port);
      await processes.until(host, async () => {
        const response = await request("/ready");
        const ready = await response.json().catch(() => null);
        return response.ok && ready?.adapterReady === true;
      });
      return true;
    })) return;
    for (const attempt of attempts) {
      if (abort.signal.aborted) break;
      await checkAttempt(attempt, evidence[attempt], database, directUrl, postgres.server.path, request);
    }
  } finally {
    evidence.cleanup = await stop(host).catch(() => false) ? passed() : cleanupFailed();
  }
}

async function run() {
  mkdirSync(env.HOME, { mode: 0o700 });
  try {
    metadata();
  } catch {
    result.metadata = blocker("fixture metadata or workerd version probe failed");
  }
  const pooled = cases.filter(({ route }) => route === "pooled");
  const pkg = poolerVersion(env);
  for (const entry of pooled) result.cases[caseKey(entry)].setup.package = pkg;
  if (pkg.version) result.versions.pgbouncer = pkg.version;
  let postgres;
  let pooler;
  if (await setup(result, "postgres", "disposable Postgres setup failed", async () => {
    postgres = await startPostgres({ scratch, env, ...processes, port: await openPort(),
      databases: cases.map(({ database }) => database), settings: [
        "-c", "log_statement=all", "-c", "log_line_prefix=l2|%d|%c|", "-c", "log_parameter_max_length=0",
        "-c", "log_parameter_max_length_on_error=0", "-c", "statement_timeout=5000", "-c", "lc_messages=C",
      ] });
    const version = /^postgres \(PostgreSQL\) (\d+\.\d+)$/.exec(postgres.version)?.[1];
    if (version) result.versions.postgres = version;
    return true;
  })) {
    if (pkg.status === "passed") await setup(result, "pooler", "disposable PgBouncer setup failed", async () => {
      pooler = await startPooler({ scratch, env, ...processes }, postgres, pooled.map(({ database }) => database));
      return true;
    });
  }
  for (const entry of cases) {
    const { setup: stages } = result.cases[caseKey(entry)];
    stages.postgres = result.postgres ?? notRun();
    if (entry.route === "pooled" && result.pooler) stages.pooler = result.pooler;
    if (!postgres || abort.signal.aborted) continue;
    try {
      await checkCase(entry, postgres, pooler);
    } catch {
      result.cases[caseKey(entry)].harness = blocker("unexpected case harness failure");
    }
  }
}

try {
  await run();
} catch {
  result.harness = blocker("unexpected fixture harness failure");
} finally {
  const stopped = await processes.stopAll();
  let removed = false;
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    removed = true;
  } catch {}
  result.cleanup = { ...(stopped && removed ? passed() : cleanupFailed()), processesStopped: stopped, stateRemoved: removed };
  result.interrupted = abort.signal.aborted;
  result.status = !result.metadata && !result.harness && matrixPassed(result) ? "passed" : "failed";
  writeFileSync(join(output, "better-auth-l2.json"), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  for (const route of ["direct", "pooled"]) {
    const descriptions = ["node", "workerd"].map((runtime) => {
      const record = result.cases[`${runtime}/${route}`];
      if (casePassed(record, route)) return `${runtime}: passed`;
      const issues = Object.entries(record.setup).filter(([, stage]) => stage.status === "setup blocker")
        .map(([name]) => `${name} setup blocker`);
      const behavior = attempts.flatMap((attempt) => Object.entries(record[attempt])
        .filter(([, stage]) => !["passed", "not run"].includes(stage.status)).map(([stage, value]) => `${attempt}.${stage} ${value.status}`));
      if (record.cleanup.status === "cleanup failure") issues.push("cleanup failure");
      return `${runtime}: ${[...issues, ...behavior].join(", ") || "not run"}`;
    });
    console.log(`${route} | ${descriptions.join(" | ")}`);
  }
  console.log(`L2 ${result.status}; cleanup ${result.cleanup.status}. Evidence: ${join(output, "better-auth-l2.json")}`);
  if (result.status !== "passed") process.exitCode = 1;
}
