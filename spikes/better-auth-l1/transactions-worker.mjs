import { serveTransactions } from "./transactions.mjs";

export default {
  async fetch(request, env) {
    try {
      return await serveTransactions(request, env, "workerd");
    } catch {
      return new Response(null, { status: 500 });
    }
  },
};
