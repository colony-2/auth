import { decodeBytes, encodeBytes, hmac, hmacKey } from "./crypto.ts";

interface FirstPartyMacaroon {
  nonce: Uint8Array<ArrayBuffer>;
  terms: readonly string[];
  signature: Uint8Array<ArrayBuffer>;
}

export const maxDepth = 8;
export const maxBearerLength = 12_000;
const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const keyGenerator = utf8.encode("macaroons-key-generator");
const nonceLength = 16;
const signatureLength = 32;

export function writeMacaroon({ nonce, terms, signature }: FirstPartyMacaroon): string {
  return encodeBytes(utf8.encode(JSON.stringify({
    i64: encodeBytes(nonce), c: terms.map((term) => ({ i: term })), s64: encodeBytes(signature),
  })));
}

export function readMacaroon(encoded: string): FirstPartyMacaroon {
  if (encoded.length > maxBearerLength) throw new Error("oversized macaroon");
  const { i64, c: caveats, s64 } = JSON.parse(decoder.decode(decodeBytes(encoded)));
  const nonce = decodeBytes(i64);
  const signature = decodeBytes(s64);
  if (nonce.length !== nonceLength || signature.length !== signatureLength ||
      !Array.isArray(caveats) || !caveats.length || caveats.length > maxDepth + 1) {
    throw new Error("invalid macaroon structure");
  }
  const terms = caveats.map((caveat: unknown) => {
    if (typeof caveat !== "object" || caveat === null || !("i" in caveat) ||
        typeof caveat.i !== "string" || !caveat.i || Object.keys(caveat).length !== 1) {
      throw new Error("invalid first-party caveat");
    }
    return caveat.i;
  });
  const macaroon = { nonce, terms, signature };
  if (writeMacaroon(macaroon) !== encoded) throw new Error("noncanonical macaroon");
  return macaroon;
}

async function rootSignature(key: Uint8Array<ArrayBuffer>, nonce: Uint8Array<ArrayBuffer>) {
  return hmac(await hmac(keyGenerator, key), nonce);
}

export async function mintMacaroon(key: Uint8Array<ArrayBuffer>, rootTerm: string): Promise<FirstPartyMacaroon> {
  const nonce = crypto.getRandomValues(new Uint8Array(nonceLength));
  return appendMacaroon({ nonce, terms: [], signature: await rootSignature(key, nonce) }, rootTerm);
}

export async function appendMacaroon(parent: FirstPartyMacaroon, term: string): Promise<FirstPartyMacaroon> {
  if (!term || parent.terms.length >= maxDepth + 1) throw new Error("invalid new macaroon caveat");
  return { nonce: parent.nonce, terms: [...parent.terms, term], signature: await hmac(parent.signature, utf8.encode(term)) };
}

export async function verifyMacaroon(key: Uint8Array<ArrayBuffer>, macaroon: FirstPartyMacaroon): Promise<boolean> {
  const { nonce, terms, signature } = macaroon;
  const last = terms.at(-1);
  if (!last) return false;
  let previous = await rootSignature(key, nonce);
  for (const term of terms.slice(0, -1)) previous = await hmac(previous, utf8.encode(term));
  return crypto.subtle.verify("HMAC", await hmacKey(previous), signature, utf8.encode(last));
}
