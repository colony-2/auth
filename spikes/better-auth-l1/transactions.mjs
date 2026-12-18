import { betterAuth } from "better-auth";
import { authOptions, fixturePool, loopback } from "./auth.mjs";

const dbNames = {
  node: ["l2_node_direct", "l2_node_pooled"],
  workerd: ["l2_workerd_direct", "l2_workerd_pooled"],
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function write(adapter, attempt, userId, sessionId, token) {
  const sentinel = new Error("intentional fixture rollback");
  let firstWrite = false;
  let secondWrite = false;
  try {
    await adapter.transaction(async (tx) => {
      const now = new Date();
      const user = await tx.create({ model: "user", forceAllowId: true, data: {
        id: userId, email: `${userId}@fixture.invalid`, name: "L2 fixture", emailVerified: true,
        createdAt: now, updatedAt: now,
      } });
      if (user.id !== userId) throw new Error("unexpected user ID");
      firstWrite = true;
      if (attempt === "rollback") throw sentinel;
      const session = await tx.create({ model: "session", forceAllowId: true, data: {
        id: sessionId, userId, token, expiresAt: new Date(now.getTime() + 3600000), createdAt: now, updatedAt: now,
      } });
      if (session.id !== sessionId || session.userId !== userId) throw new Error("unexpected session ID or link");
      secondWrite = true;
    });
    return { firstWrite, secondWrite, outcome: "resolved" };
  } catch (error) {
    return { firstWrite, secondWrite, outcome: error === sentinel ? "sentinel" : "unexpected rejection" };
  }
}

export async function serveTransactions(request, env, runtime) {
  const url = new URL(request.url);
  const ready = request.method === "GET" && url.pathname === "/ready";
  const attempt = url.pathname === "/commit" ? "commit" : url.pathname === "/rollback" ? "rollback" : null;
  if (url.hostname !== loopback || url.origin !== env.FIXTURE_ORIGIN || url.search ||
      !env.FIXTURE_TOKEN || request.headers.get("x-fixture-token") !== env.FIXTURE_TOKEN ||
      !(ready || (request.method === "POST" && attempt))) return new Response(null, { status: 404 });
  const userId = request.headers.get("x-fixture-user");
  const sessionId = request.headers.get("x-fixture-session");
  const token = request.headers.get("x-fixture-session-token");
  if (!ready && (!uuid.test(userId) || !uuid.test(sessionId) || !/^[0-9a-f]{64}$/.test(token))) {
    return new Response(null, { status: 400 });
  }
  if (!dbNames[runtime].includes(env.FIXTURE_DATABASE_NAME)) return new Response(null, { status: 500 });
  const pool = fixturePool(env.FIXTURE_DATABASE, env.FIXTURE_DATABASE_NAME);
  try {
    const auth = betterAuth(authOptions(pool, env.FIXTURE_ORIGIN, env.FIXTURE_SECRET));
    const { adapter } = await auth.$context;
    if (ready) return Response.json({ adapterReady: typeof adapter.transaction === "function" });
    return Response.json(await write(adapter, attempt, userId, sessionId, token));
  } finally {
    await pool.end();
  }
}
