export const cases = ["direct", "pooled"].flatMap((route) => ["node", "workerd"].map((runtime) => ({
  route, runtime, database: `l2_${runtime}_${route}`,
})));
export const attempts = ["commit", "rollback"];
export const notRun = () => ({ status: "not run" });
export const passed = () => ({ status: "passed" });
const isPassed = (stage) => stage?.status === "passed";

const sequences = {
  commit: ["BEGIN", "INSERT user", "INSERT session", "COMMIT"],
  rollback: ["BEGIN", "INSERT user", "ROLLBACK"],
};

const matchesSequence = (events, attempt) => JSON.stringify(events) === JSON.stringify(sequences[attempt]);

function statementLabel(statement) {
  if (/^(begin|commit|rollback);?$/i.test(statement)) return statement.replace(/;$/, "").toUpperCase();
  const match = /^insert into "(user|session)"\s*\(/i.exec(statement);
  return match ? `INSERT ${match[1]}` : "unexpected statement";
}

export function boundaries(log, database, attempt) {
  const events = [];
  const sessions = new Set();
  for (const line of log.split("\n")) {
    const match = /^l2\|([a-z0-9_]+)\|([0-9a-f]+\.[0-9a-f]+)\|LOG:\s+(?:statement|execute [^:]+):\s*(.*)$/.exec(line);
    if (match?.[1] !== database) continue;
    sessions.add(match[2]);
    events.push(statementLabel(match[3].trim()));
  }
  const sameSession = sessions.size === 1;
  const ok = sameSession && matchesSequence(events, attempt);
  return { status: ok ? "passed" : "behavior failure", events, sameSession };
}

export function writeResult(httpStatus, result, attempt) {
  httpStatus = Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null;
  const firstWrite = result?.firstWrite === true;
  const secondWrite = result?.secondWrite === true;
  const outcome = ["resolved", "sentinel", "unexpected rejection"].includes(result?.outcome) ? result.outcome : "unknown";
  const ok = httpStatus === 200 && firstWrite && (attempt === "commit"
    ? secondWrite && outcome === "resolved"
    : result?.secondWrite === false && outcome === "sentinel");
  return { status: ok ? "passed" : "behavior failure", httpStatus, firstWrite, secondWrite, outcome };
}

export function persistence(counts, expected) {
  const normalized = Object.fromEntries(["users", "sessions", "linked"].map((key) => [key,
    Number.isSafeInteger(counts?.[key]) && counts[key] >= 0 ? counts[key] : null,
  ]));
  const ok = Object.values(normalized).every((count) => count === expected);
  return { status: ok ? "passed" : "behavior failure", ...normalized };
}

export function casePassed(record, route) {
  const setup = ["postgres", "directConnectivity", "schema", "adapterReady"];
  if (route === "pooled") setup.push("package", "pooler", "pooledConnectivity", "poolMode");
  return !record?.harness && setup.every((stage) => isPassed(record?.setup?.[stage])) &&
    (route !== "pooled" || (record.setup.package.version === "1.26.1" && record.setup.poolMode.effective === "transaction")) &&
    isPassed(record.cleanup) && attempts.every((attempt) => {
      const check = record[attempt];
      return ["baseline", "write", "boundaries", "persistence"].every((stage) => isPassed(check?.[stage])) &&
        isPassed(persistence(check.baseline, 0)) && isPassed(writeResult(check.write.httpStatus, check.write, attempt)) &&
        check.boundaries.sameSession === true && matchesSequence(check.boundaries.events, attempt) &&
        isPassed(persistence(check.persistence, attempt === "commit" ? 1 : 0));
    });
}

export function matrixPassed(result) {
  return result.interrupted === false && result.cleanup?.processesStopped === true && result.cleanup.stateRemoved === true &&
    isPassed(result.cleanup) && cases.every(({ runtime, route }) =>
    casePassed(result.cases?.[`${runtime}/${route}`], route));
}
