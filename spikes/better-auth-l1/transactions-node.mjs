import { createServer } from "node:http";
import { loopback } from "./auth.mjs";
import { serveTransactions } from "./transactions.mjs";

const origin = new URL(process.env.FIXTURE_ORIGIN);
if (origin.hostname !== loopback || origin.protocol !== "http:" || !origin.port) {
  throw new Error("Fixture requires a loopback HTTP origin");
}

createServer(async (incoming, outgoing) => {
  try {
    if (incoming.headers.host !== origin.host) {
      outgoing.writeHead(404).end();
      return;
    }
    const request = new Request(new URL(incoming.url, origin), { method: incoming.method, headers: incoming.headers });
    const response = await serveTransactions(request, process.env, "node");
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    outgoing.writeHead(500).end();
  }
}).listen(Number(origin.port), loopback);
