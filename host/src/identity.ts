// A long-lived key and a self-signed certificate for it (PAIRING.md, "Keys").
// Node has no certificate builder, so this writes the few DER structures one needs.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { X509Certificate, createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { fingerprint } from "./pairing.ts";

export interface Identity {
  key: string; // PEM
  cert: string; // PEM
  fingerprint: string;
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
}
const seq = (...p: Buffer[]) => der(0x30, ...p);
const oid = (bytes: number[]) => der(0x06, Buffer.from(bytes));
const ECDSA_SHA256 = oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]); // 1.2.840.10045.4.3.2
const COMMON_NAME = oid([0x55, 0x04, 0x03]); // 2.5.4.3
const SUBJECT_ALT_NAME = oid([0x55, 0x1d, 0x11]); // 2.5.29.17
const NAME_CONSTRAINTS = oid([0x55, 0x1d, 0x1e]); // 2.5.29.30

function name(cn: string): Buffer {
  return seq(der(0x31, seq(COMMON_NAME, der(0x0c, Buffer.from(cn, "utf8")))));
}

function time(d: Date): Buffer {
  const s = d.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z"; // YYYYMMDDHHMMSSZ
  return d.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(s.slice(2))) : der(0x18, Buffer.from(s));
}

const BASIC_CONSTRAINTS = oid([0x55, 0x1d, 0x13]); // 2.5.29.19
const KEY_USAGE = oid([0x55, 0x1d, 0x0f]); // 2.5.29.15
const EXT_KEY_USAGE = oid([0x55, 0x1d, 0x25]); // 2.5.29.37
const SUBJECT_KEY_ID = oid([0x55, 0x1d, 0x0e]); // 2.5.29.14
const SERVER_AUTH = oid([0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01]); // 1.3.6.1.5.5.7.3.1
const TRUE = der(0x01, Buffer.from([0xff]));

/** An IP address's bytes for an iPAddress SAN: 4 for IPv4, 16 for IPv6. */
export function ipBytes(ip: string): Buffer {
  if (ip.includes(".") && !ip.includes(":")) return Buffer.from(ip.split(".").map(Number));
  const [head, tail = ""] = ip.split("::");
  const a = head ? head.split(":") : [];
  const b = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...a, ...Array(8 - a.length - b.length).fill("0"), ...b] : a;
  return Buffer.from(groups.flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 0xff]; }));
}

/**
 * A new ECDSA P-256 key and a self-signed certificate that never expires, optionally for some DNS names and IP
 * addresses. An `anchor` is one that clients install as a trust anchor (API access's), so it says so in the
 * extensions strict verifiers ask for (Python 3.13's VERIFY_X509_STRICT): a CA that may sign only itself, for TLS
 * servers, and only for its own names (critical name constraints), so its key can't vouch for any other site.
 */
export function makeIdentity(commonName: string, dnsNames: string[] = [], ips: string[] = [], anchor = false): Identity {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const names = [...dnsNames.map((n) => der(0x82, Buffer.from(n, "ascii"))), ...ips.map((ip) => der(0x87, ipBytes(ip)))];
  // Name constraints permit exactly these names: each DNS name, and each address with an all-ones mask (/32, /128).
  const permitted = [
    ...dnsNames.map((n) => seq(der(0x82, Buffer.from(n, "ascii")))),
    ...ips.map((ip) => { const b = ipBytes(ip); return seq(der(0x87, Buffer.concat([b, Buffer.alloc(b.length, 0xff)]))); }),
  ];
  const ext = (id: Buffer, value: Buffer, critical = false) => seq(id, ...(critical ? [TRUE] : []), der(0x04, value));
  // The key's ID: SHA-1 of the subjectPublicKey's bits, RFC 5280's method 1 (the SPKI's last 65 bytes for P-256).
  const keyId = createHash("sha1").update(spki.subarray(spki.length - 65)).digest();
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x40; // positive, with no leading zero byte (DER wants the shortest form)
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), // v3
    der(0x02, serial),
    seq(ECDSA_SHA256),
    name(commonName),
    seq(time(new Date(Date.now() - 86_400_000)), time(new Date("9999-12-31T23:59:59Z"))),
    name(commonName),
    spki,
    ...(names.length && anchor
      ? [der(0xa3, seq(
        ext(BASIC_CONSTRAINTS, seq(TRUE, der(0x02, Buffer.from([0]))), true),
        ext(KEY_USAGE, der(0x03, Buffer.from([0x02, 0x84])), true), // digitalSignature, keyCertSign
        ext(EXT_KEY_USAGE, seq(SERVER_AUTH)),
        ext(SUBJECT_KEY_ID, der(0x04, keyId)),
        ext(SUBJECT_ALT_NAME, seq(...names)),
        ext(NAME_CONSTRAINTS, seq(der(0xa0, ...permitted)), true),
      ))]
      : names.length ? [der(0xa3, seq(ext(SUBJECT_ALT_NAME, seq(...names))))] : []),
  );
  const signature = sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" });
  const cert = seq(tbs, seq(ECDSA_SHA256), der(0x03, Buffer.from([0]), signature));
  const pem = `-----BEGIN CERTIFICATE-----\n${cert.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }) as string, cert: pem, fingerprint: fingerprint(pem) };
}

/** The host's identity from its data folder, made on first start, readable only by its user. */
export function loadIdentity(dir: string, commonName: string): Identity {
  const keyPath = join(dir, "host.key");
  const certPath = join(dir, "host.crt");
  if (!existsSync(keyPath) || !existsSync(certPath)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const made = makeIdentity(commonName);
    writeFileSync(keyPath, made.key, { mode: 0o600 });
    writeFileSync(certPath, made.cert, { mode: 0o600 });
  }
  chmodSync(keyPath, 0o600);
  const key = readFileSync(keyPath, "utf8");
  const cert = readFileSync(certPath, "utf8");
  // Refuse a certificate that isn't for this key.
  if (!new X509Certificate(cert).checkPrivateKey(createPrivateKey(key))) throw new Error(`${certPath} doesn't match ${keyPath}`);
  return { key, cert, fingerprint: fingerprint(cert) };
}
