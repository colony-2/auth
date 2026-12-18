import assert from "node:assert/strict";
import test from "node:test";
import { boundaries, cases, matrixPassed, passed, persistence, writeResult } from "./l2-evidence.mjs";

const database = "l2_node_direct";
const statement = (sql, session = "feed.123", field = "statement", db = database) =>
  `l2|${db}|${session}|LOG:  ${field}: ${sql}`;
const begin = statement("begin");
const user = statement('insert into "user" ("id") values ($1)', "feed.123", "execute <unnamed>");
const session = statement('insert into "session" ("id") values ($1)', "feed.123", "execute <unnamed>");
const log = (...lines) => lines.join("\n");
const commit = boundaries(log(begin, user, session, statement("commit")), database, "commit");
const rollback = boundaries(log(begin, user, statement("rollback")), database, "rollback");

test("recognizes only the ordered commit and rollback evidence for the case", () => {
  assert.deepEqual(commit, { status: "passed", events: ["BEGIN", "INSERT user", "INSERT session", "COMMIT"], sameSession: true });
  assert.deepEqual(rollback, { status: "passed", events: ["BEGIN", "INSERT user", "ROLLBACK"], sameSession: true });
  const otherDatabase = statement("commit", "feed.456", "statement", "l2_node_pooled");
  assert.deepEqual(boundaries(log(begin, user, otherDatabase, statement("rollback")), database, "rollback"), rollback);
});

test("rejects missing, extra, out-of-order and cross-session boundaries or writes", () => {
  for (const lines of [[begin, user], [begin, user, session, statement("rollback")], [user, begin, statement("rollback")],
    [begin, user, statement("rollback", "feed.456")], [begin, user, statement("rollback to savepoint x")]]) {
    assert.equal(boundaries(log(...lines), database, "rollback").status, "behavior failure");
  }
});

test("redacts arbitrary statement, response and SQL fields; fails incorrect outcomes", () => {
  const trace = boundaries(log(begin, user, statement("SELECT private_value"), "DETAIL: private_value"), database, "rollback");
  assert.deepEqual(trace.events, ["BEGIN", "INSERT user", "unexpected statement"]);
  const write = writeResult(200, { firstWrite: true, secondWrite: false, outcome: "private_value", body: "private_value" }, "rollback");
  assert.deepEqual(write, { status: "behavior failure", httpStatus: 200, firstWrite: true, secondWrite: false, outcome: "unknown" });
  assert.equal(writeResult(200, { firstWrite: false, secondWrite: false, outcome: "sentinel" }, "rollback").status, "behavior failure");
  assert.deepEqual(persistence({ users: 1, sessions: 1, linked: 0, token: "private_value" }, 1),
    { status: "behavior failure", users: 1, sessions: 1, linked: 0 });
});

test("requires all four cases, pooler proof, persistence and complete cleanup", () => {
  const counts = (count) => ({ ...passed(), users: count, sessions: count, linked: count });
  const all = () => ({ interrupted: false, cleanup: { ...passed(), processesStopped: true, stateRemoved: true },
    cases: Object.fromEntries(cases.map(({ runtime, route }) => [`${runtime}/${route}`, {
      setup: { postgres: passed(), directConnectivity: passed(), schema: passed(), adapterReady: passed(),
        package: { ...passed(), version: "1.26.1" }, pooler: passed(), pooledConnectivity: passed(),
        poolMode: { ...passed(), effective: "transaction" } },
      commit: { baseline: counts(0), boundaries: commit, persistence: counts(1),
        write: writeResult(200, { firstWrite: true, secondWrite: true, outcome: "resolved" }, "commit") },
      rollback: { baseline: counts(0), boundaries: rollback, persistence: counts(0),
        write: writeResult(200, { firstWrite: true, secondWrite: false, outcome: "sentinel" }, "rollback") }, cleanup: passed(),
    }])) });
  assert.equal(matrixPassed(all()), true);
  const record = "workerd/pooled";
  for (const breakMatrix of [
    (result) => delete result.cases[record],
    (result) => { result.cases[record].setup.package = { status: "setup blocker" }; },
    (result) => { result.cases[record].setup.poolMode.effective = "session"; },
    (result) => { result.cases[record].rollback.persistence.users = 1; },
    (result) => { result.cleanup.stateRemoved = false; },
    (result) => { result.interrupted = true; },
  ]) {
    const result = all();
    breakMatrix(result);
    assert.equal(matrixPassed(result), false);
  }
});
