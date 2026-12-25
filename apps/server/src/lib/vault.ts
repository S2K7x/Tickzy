import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Envelope encryption for provider credentials at rest (SEC-6, ADR-038; threat model §6.2 token theft).
 * - Every secret gets a fresh 256-bit data key (DEK); the secret is sealed with AES-256-GCM under the DEK.
 * - The DEK is wrapped (AES-256-GCM) by a master key-encryption key (KEK) named by a key id, so KEKs can rotate:
 *   new secrets use the first configured key, older blobs still open with any configured key id.
 * - Additional authenticated data binds a blob to its place (table, workspace, row, purpose): a blob copied into
 *   another row or tenant fails to open, so a SQL-level swap cannot move a token between workspaces.
 * KEKs come from configuration today (`TOKEN_ENCRYPTION_KEYS`); a cloud KMS can implement `KeyWrapper` later
 * without changing stored blobs' format. Plain text never leaves `open`'s caller; nothing here logs.
 */
export interface KeyWrapper {
  /** Wraps a DEK with the current KEK. */
  wrap(dek: Buffer, aad: Buffer): { kid: string; wrapped: string };
  /** Unwraps with the named KEK; throws if the key is unknown or the data was tampered with. */
  unwrap(kid: string, wrapped: string, aad: Buffer): Buffer;
}

export interface Vault {
  seal(plaintext: string, context: string): Buffer;
  open(blob: Buffer, context: string): string;
  /** Key id that sealed a blob (for rotation reports), or null when unreadable. */
  keyId(blob: Buffer): string | null;
}

interface Envelope { v: 1; kid: string; wk: string; iv: string; tag: string; ct: string }

function gcmSeal(key: Buffer, plain: Buffer, aad: Buffer) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { iv, ct, tag: c.getAuthTag() };
}
function gcmOpen(key: Buffer, iv: Buffer, ct: Buffer, tag: Buffer, aad: Buffer): Buffer {
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAAD(aad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

/**
 * Local KEKs from configuration: `kid:base64key,kid2:base64key2` — 32-byte keys; the FIRST is used to wrap new DEKs.
 */
export function parseKeyring(spec: string): Map<string, Buffer> {
  const ring = new Map<string, Buffer>();
  for (const part of spec.split(",").map((p) => p.trim()).filter(Boolean)) {
    const sep = part.indexOf(":");
    const kid = part.slice(0, sep);
    const key = Buffer.from(part.slice(sep + 1), "base64");
    if (sep < 1 || !/^[A-Za-z0-9_-]{1,32}$/.test(kid)) throw new Error("TOKEN_ENCRYPTION_KEYS: each entry is <key-id>:<base64 key>");
    if (key.length !== 32) throw new Error(`TOKEN_ENCRYPTION_KEYS: key "${kid}" must be 32 bytes (base64 of 32 random bytes)`);
    if (ring.has(kid)) throw new Error(`TOKEN_ENCRYPTION_KEYS: duplicate key id "${kid}"`);
    ring.set(kid, key);
  }
  if (!ring.size) throw new Error("TOKEN_ENCRYPTION_KEYS: no keys");
  return ring;
}

export function localKeyWrapper(ring: Map<string, Buffer>): KeyWrapper {
  const [currentKid] = ring.keys();
  return {
    wrap(dek, aad) {
      const { iv, ct, tag } = gcmSeal(ring.get(currentKid!)!, dek, aad);
      return { kid: currentKid!, wrapped: Buffer.concat([iv, tag, ct]).toString("base64") };
    },
    unwrap(kid, wrapped, aad) {
      const kek = ring.get(kid);
      if (!kek) throw new Error(`unknown key id "${kid}"`);
      const b = Buffer.from(wrapped, "base64");
      return gcmOpen(kek, b.subarray(0, 12), b.subarray(28), b.subarray(12, 28), aad);
    },
  };
}

export function createVault(wrapper: KeyWrapper): Vault {
  const aadOf = (context: string) => Buffer.from(`tickzy-vault-v1\n${context}`, "utf8");
  const parse = (blob: Buffer): Envelope => {
    const e = JSON.parse(blob.toString("utf8")) as Envelope;
    if (e.v !== 1 || typeof e.kid !== "string" || typeof e.wk !== "string" || typeof e.iv !== "string" || typeof e.tag !== "string" || typeof e.ct !== "string") {
      throw new Error("not a vault envelope");
    }
    return e;
  };
  return {
    seal(plaintext, context) {
      const aad = aadOf(context);
      const dek = randomBytes(32);
      try {
        const { iv, ct, tag } = gcmSeal(dek, Buffer.from(plaintext, "utf8"), aad);
        const { kid, wrapped } = wrapper.wrap(dek, aad);
        const env: Envelope = { v: 1, kid, wk: wrapped, iv: iv.toString("base64"), tag: tag.toString("base64"), ct: ct.toString("base64") };
        return Buffer.from(JSON.stringify(env), "utf8");
      } finally {
        dek.fill(0);
      }
    },
    open(blob, context) {
      const e = parse(blob);
      const aad = aadOf(context);
      const dek = wrapper.unwrap(e.kid, e.wk, aad);
      try {
        return gcmOpen(dek, Buffer.from(e.iv, "base64"), Buffer.from(e.ct, "base64"), Buffer.from(e.tag, "base64"), aad).toString("utf8");
      } finally {
        dek.fill(0);
      }
    },
    keyId(blob) {
      try { return parse(blob).kid; } catch { return null; }
    },
  };
}

/** The AAD context of a member's own Slack user token (ADR-056). */
export const memberSlackContext = (workspaceId: string, accountId: string) => `member_slack_accounts/${workspaceId}/${accountId}/credentials`;
/** The AAD context of a channel connection's credentials: bound to the table, tenant and row. */
export const connectionContext = (workspaceId: string, connectionId: string) => `channel_connections/${workspaceId}/${connectionId}/credentials`;
