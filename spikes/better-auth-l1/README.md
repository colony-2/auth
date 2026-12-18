# Better Auth L1: local Workers and Node

From the repository root, on glibc Linux x64 or arm64 with Node 22.19+ and npm:

```sh
cd spikes/better-auth-l1 && npm ci --include=dev --no-audit --no-fund && npm run check
```

This fixture has its own lockfile. It starts disposable PostgreSQL from the locked
npm distribution; no system Postgres installation, Docker, IdP, or Cloudflare
credentials are needed. PostgreSQL cannot run as root, so a root-run fixture starts
just the database subprocess as the existing `nobody` user. All listeners are
bound to `127.0.0.1`. The harness stops the processes and removes the temporary
cluster and local Worker state when the run ends.

Both hosts instantiate the same Better Auth configuration with passkey, SSO,
SCIM, and JWT. Only the readiness probe and `GET /api/auth/get-session` are
exposed. The SCIM verifier denies all callers; no provider is configured or
tested. `seed.mjs` applies the built-in Postgres migration from the shared plugin
schema to two empty databases, then uses the same seed procedure to write a
unique user and session to each. Both sessions are read with cookie caching and
secondary storage off. The signed token cookie carries no user data. The check
matches the returned session ID and user ID/name against that database's seed;
then a fresh request sends no cookie and must return HTTP 200 with JSON `null`.

The runner invokes `wrangler deploy --dry-run` with only this configuration. It
counts the uncompressed modules in the upload artifact, checks that the count
matches Wrangler's rounded `Total Upload`, and fails L1 above the [64 MiB Workers
limit](https://developers.cloudflare.com/workers/platform/limits/#worker-size).
It profiles the same bundle with `wrangler check startup`. The profile is a
local workerd diagnostic, not a measurement of deployed startup. No Worker is
uploaded.

The final line gives the evidence directory; set `L1_OUT` to choose it. It
contains the redacted JSON result (including source fingerprint and versions),
the dry-run transcript, the local startup transcript, and the CPU profile. A
failed assertion exits nonzero; checks blocked by an earlier stage are marked
`not run`. The published evidence omits session cookies, database credentials,
secrets, and raw HTTP bodies.

## L2: local transaction pooling

From the repository root, with the same Linux and Node prerequisites and the
approved PgBouncer **1.26.1** on `PATH`:

```sh
cd spikes/better-auth-l1 && npm ci --include=dev --no-audit --no-fund && npm run check:l2
```

This uses four fresh fixture databases: Node and local workerd, each directly
against Postgres and through PgBouncer. A plain SQL client verifies the pooled
database endpoint; PgBouncer's admin `SHOW POOLS` checks that the exact
database/user pool reports `transaction` mode. The runtime uses the same tested
endpoint and never falls back to direct Postgres.

Both runtimes call the same Better Auth adapter transaction through the L1 pool
configuration. For each case, the harness requires these ordered Postgres
statements on one backend session per attempt, and checks persistence by
opening a separate direct SQL connection before teardown:

| Attempt | Postgres boundaries and writes | Independent SQL counts (user / session / linked pair) |
| --- | --- | --- |
| Commit | `BEGIN → INSERT user → INSERT session → COMMIT` | `1 / 1 / 1` |
| Rollback | `BEGIN → INSERT user → ROLLBACK` | `0 / 0 / 0` |

The rollback error is injected only after the first adapter insert returns its
expected ID. Its identity must escape the transaction callback unchanged. No
rows are deleted before inspection. The fixture-only writer runs on loopback
under a disposable token; it is not an L1 or production route.

The runner prints a Node/workerd matrix and writes redacted `better-auth-l2.json`
in the indicated directory (or `L2_OUT`). It exits nonzero for setup blockers,
failed assertions, incomplete cases, or failed cleanup. Downstream checks that
could not execute are `not run`. The runner removes scratch state and processes,
including on handled `SIGINT` or `SIGTERM`. On a root-run host, let the
unprivileged database subprocesses traverse the system temp parent (such as
the default `/tmp`); credential files stay private. Auth's candidate hook
requires the same L2 suite and exports its redacted result. This is not a
managed Hyperdrive test, and nothing is deployed.
