import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cases, matrixPassed } from "../../../../spikes/better-auth-l1/l2-evidence.mjs";

const [candidate, outbox] = process.argv.slice(2);
const checks = {};

function run(id, args, inspect = () => ["passed", "Command completed."]) {
  const log = join(outbox, `${id}.log`);
  writeFileSync(log, `Candidate: ${candidate}\n$ npm ${args.join(" ")}\n`);
  const fd = openSync(log, "a");
  let result;
  try {
    result = spawnSync("npm", args, { stdio: ["ignore", fd, fd] });
  } finally {
    closeSync(fd);
  }
  const [status, reason] = result.status === 0
    ? inspect(log)
    : ["failed", result.error?.message ?? (result.signal ? `Signal ${result.signal}` : `Exit ${result.status}`)];
  checks[id] = status;
  writeFileSync(log, `\n${status}: ${reason}\n`, { flag: "a" });
}

function runVitest(id, args, filters = []) {
  const report = `${id}.vitest.json`;
  run(id, [...args, "--", ...filters, "--passWithNoTests", "--reporter=default", "--reporter=json", `--outputFile=${report}`], () => {
    let counts;
    try {
      counts = JSON.parse(readFileSync(report, "utf8"));
    } catch {
      return ["skipped", "Incomplete: Vitest did not produce a readable test report."];
    }
    const { numTotalTests: total, numPassedTests: passed, numFailedTests: failed,
      numPendingTests: skipped, numTodoTests: todo, success } = counts ?? {};
    if (success === false || failed > 0) return ["failed", "Vitest reported a failure."];
    if (success !== true || !Number.isSafeInteger(total) || total < 1 || passed !== total || skipped !== 0 || todo !== 0) {
      return ["skipped", `Incomplete: ${passed} passed of ${total}, ${skipped} skipped, ${todo} todo.`];
    }
    return ["passed", `${passed} tests passed.`];
  });
}

function requireCompletion(pattern, description, expectedLines) {
  return (log) => {
    const output = readFileSync(log, "utf8");
    const count = output.match(pattern)?.length ?? 0;
    const lines = new Set(output.split(/\r?\n/));
    const missing = expectedLines.filter((line) => !lines.has(line));
    if (missing.length) return ["skipped", `Incomplete: missing ${missing.join("; ")}.`];
    return count > 0
      ? ["passed", `${count} ${description}.`]
      : ["skipped", `Incomplete: no ${description} reported.`];
  };
}

function runBetterAuthL2(rootInstalled) {
  const id = "better-auth-l2";
  const evidence = join(outbox, `${id}.json`);
  const fixture = ["--prefix", "spikes/better-auth-l1"];
  const env = { ...process.env, L2_OUT: outbox };
  const npm = (args) => spawnSync("npm", [...fixture, ...args], { env, stdio: "ignore" });
  const unrun = Object.fromEntries(cases.map(({ runtime, route }) => [`${runtime}/${route}`, { status: "not run" }]));
  const install = rootInstalled && npm(["ci", "--include=dev", "--no-audit", "--no-fund"]).status === 0;
  let details = { status: "failed", cases: unrun, matrix: "not run" };
  let reason = "Root dependency installation failed.";
  if (rootInstalled && !install) reason = "Fixture dependency installation failed (setup blocker).";
  if (install) {
    writeFileSync(evidence, JSON.stringify(details), { mode: 0o600 });
    const command = npm(["run", "check:l2"]);
    try {
      details = JSON.parse(readFileSync(evidence, "utf8"));
    } catch {}
    if (command.status === 0 && details.status === "passed" && matrixPassed(details)) {
      reason = "All four L2 cases passed; PgBouncer 1.26.1 and effective transaction mode confirmed.";
      checks[id] = "passed";
    } else {
      reason = details.matrix === "not run" ? "L2 command did not produce matrix evidence." : "L2 matrix did not pass.";
    }
  }
  checks[id] ??= rootInstalled ? "failed" : "skipped";
  writeFileSync(evidence, `${JSON.stringify({ ...details, candidate, fixtureInstall: install ? "passed" : rootInstalled ? "setup blocker" : "not run" }, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(join(outbox, `${id}.log`), `Candidate: ${candidate}\n${checks[id]}: ${reason} See ${id}.json.\n`);
}

const suites = {
  typecheck: () => run("typecheck", ["run", "typecheck"]),
  "typecheck-ui": () => run("typecheck-ui", ["run", "typecheck:ui"]),
  unit: () => runVitest("unit", ["test"], ["--exclude", "tests/ui/**", "--exclude", "tests/management/openapi-contract.test.ts"]),
  contract: () => runVitest("contract", ["run", "test:contract"]),
  ui: () => runVitest("ui", ["run", "test:ui"]),
  integration: () => run("integration", ["run", "test:integration"], requireCompletion(/^integration test passed$/gm, "Worker integration completion", [
    "PASS Reports independent offline attenuation, canonical ownership and isolation",
    "PASS Reports Worker-native macaroon issuance and renewal interoperate with the offline TypeScript holder",
    "PASS Reports Worker rejects malformed, altered and truncated native proofs",
    "PASS Reports recipient renewal and originating-session cutoff",
  ])),
  demo: () => run("demo", ["run", "demo:test"], requireCompletion(/^PASS .+$/gm, "passing demo scenarios", [
    "PASS Workspace OpenAPI republish preserves exact ownership",
    "PASS Workspace offline object and path handoffs",
    "PASS Workspace kept grants follow published policy but exact grants do not move",
    "PASS Workspace direct renewal and linked logout cutoff",
  ])),
};

run("install", ["ci", "--include=dev", "--no-audit", "--no-fund"]);
for (const [id, check] of Object.entries(suites)) {
  if (checks.install === "passed") {
    check();
  } else {
    checks[id] = "skipped";
    writeFileSync(join(outbox, `${id}.log`), `Candidate: ${candidate}\nskipped: dependency installation failed.\n`);
  }
}
runBetterAuthL2(checks.install === "passed");

const failed = Object.keys(checks).filter((id) => checks[id] === "failed");
const incomplete = Object.keys(checks).filter((id) => checks[id] === "skipped");
const problems = [failed.length && `Failed: ${failed.join(", ")}.`, incomplete.length && `Incomplete: ${incomplete.join(", ")}.`].filter(Boolean);
const result = {
  status: problems.length ? "failed" : "passed",
  summary: `${problems.length ? problems.join(" ") : "All required local auth checks passed."} See checks.json and per-check logs.`,
  checks,
};
writeFileSync(join(outbox, "checks.json"), `${JSON.stringify({ candidate, ...result }, null, 2)}\n`);
console.log(JSON.stringify(result));
