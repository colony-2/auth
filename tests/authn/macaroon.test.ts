import { describe, expect, it } from "vitest";
import { appendMacaroon, maxDepth, mintMacaroon, readMacaroon, verifyMacaroon, writeMacaroon } from "../../src/delegation/macaroon";

const rootKey = new Uint8Array(32).fill(0x42);
const vector = {
  i64: "gIGCg4SFhoeIiYqLjI2Ojw",
  c: [{ i: '{"audience":"réports"}' }],
  s64: "whwIMAzpJAuzp7hCrfyR2_qzCgFgG_mPnpb1P3koXFY",
};
const encode = (envelope: unknown) => Buffer.from(JSON.stringify(envelope)).toString("base64url");

describe("first-party macaroon backend", () => {
  it("verifies and independently reproduces the macaroon@3.0.4 v2 vector", async () => {
    const root = readMacaroon(encode(vector));
    expect(await verifyMacaroon(rootKey, root)).toBe(true);
    const child = await appendMacaroon(root, '{"owner":"alpha"}');
    const grandchild = await appendMacaroon(child, '{"expires":60}');
    expect(await verifyMacaroon(rootKey, child)).toBe(true);
    expect(await verifyMacaroon(rootKey, grandchild)).toBe(true);
    expect(Buffer.from(child.signature).toString("base64url")).toBe("U7hHMPrZlf8pCZRcWbXu5HCYWdWAQEdURF5D1hnMu-8");
    expect(Buffer.from(grandchild.signature).toString("base64url")).toBe("bYhUzr0qbpPSYh5epaHRk1IxPOSelI6Bo2u1c6TbtMA");
    expect(writeMacaroon(root)).toBe(encode(vector));
  });

  it("bounds and rejects malformed, noncanonical, or unsupported wire fields", () => {
    for (const envelope of [null, [vector], { ...vector, c: [] },
      { ...vector, c: Array(maxDepth + 2).fill(vector.c[0]) },
      { ...vector, c: [{ i: "third-party", v64: "AA" }] },
      { ...vector, c: [{ i64: "AA" }] }, { ...vector, c: [{ i: "" }] },
      { ...vector, l: "unexpected-location" }, { ...vector, s64: "AA" },
      { ...vector, i64: "AA" }, { s64: vector.s64, i64: vector.i64, c: vector.c }]) {
      expect(() => readMacaroon(encode(envelope))).toThrow();
    }
    for (const encoded of [encode(vector) + "=", "_w", "a".repeat(12_001)]) {
      expect(() => readMacaroon(encoded)).toThrow();
    }
  });

  it("rejects changed nonce, signature, and caveat bytes or order", async () => {
    const root = await mintMacaroon(rootKey, "root");
    const first = await appendMacaroon(root, "first");
    const child = await appendMacaroon(first, "second");
    expect(await verifyMacaroon(rootKey, readMacaroon(writeMacaroon(child)))).toBe(true);
    for (const modified of [
      { ...child, nonce: new Uint8Array(16).fill(child.nonce[0] ^ 1) },
      { ...child, signature: root.signature },
      { ...child, terms: ["modified root", "first", "second"] },
      { ...child, terms: ["root", "first", "changed"] },
      { ...child, terms: ["root", "second", "first"] },
      { ...child, terms: ["root", "second"] },
    ]) {
      expect(await verifyMacaroon(rootKey, readMacaroon(writeMacaroon(modified)))).toBe(false);
    }
  });
});
