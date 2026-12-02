import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { connectionContext, createVault, localKeyWrapper, parseKeyring } from "./vault.ts";

/** SEC-6 (ADR-038): envelope encryption of provider tokens. */
const key = () => randomBytes(32).toString("base64");
// A fake bot token, built at runtime (a token-shaped literal would rightly trip the secret scanner).
const TOKEN = ["xoxb", "1234567890", "0987654321", randomBytes(12).toString("hex")].join("-");

describe("vault", () => {
  const k1 = key();
  const vault = createVault(localKeyWrapper(parseKeyring(`k2026a:${k1}`)));
  const ctx = connectionContext("ws_A", "chc_1");

  it("round-trips; the stored blob never contains the secret; every seal is different", () => {
    const a = vault.seal(TOKEN, ctx);
    const b = vault.seal(TOKEN, ctx);
    expect(vault.open(a, ctx)).toBe(TOKEN);
    expect(a.toString("utf8")).not.toContain("xoxb");
    expect(a.equals(b)).toBe(false);
    expect(vault.keyId(a)).toBe("k2026a");
  });

  it("a blob moved to another row or workspace does not open (bound by AAD)", () => {
    const blob = vault.seal(TOKEN, ctx);
    expect(() => vault.open(blob, connectionContext("ws_B", "chc_1"))).toThrow();
    expect(() => vault.open(blob, connectionContext("ws_A", "chc_2"))).toThrow();
  });

  it("tampering with any part is detected", () => {
    const blob = vault.seal(TOKEN, ctx);
    const env = JSON.parse(blob.toString("utf8"));
    for (const field of ["ct", "tag", "iv", "wk"]) {
      const bad = { ...env, [field]: Buffer.from(Buffer.from(env[field], "base64").map((x, i) => (i === 0 ? x ^ 1 : x))).toString("base64") };
      expect(() => vault.open(Buffer.from(JSON.stringify(bad)), ctx), field).toThrow();
    }
    expect(() => vault.open(Buffer.from("garbage"), ctx)).toThrow();
  });

  it("key rotation: new blobs use the first key, old blobs still open; a removed key no longer opens", () => {
    const old = vault.seal(TOKEN, ctx);
    const rotated = createVault(localKeyWrapper(parseKeyring(`k2027:${key()},k2026a:${k1}`)));
    expect(rotated.open(old, ctx)).toBe(TOKEN);
    expect(rotated.keyId(rotated.seal(TOKEN, ctx))).toBe("k2027");
    const without = createVault(localKeyWrapper(parseKeyring(`k2027:${key()}`)));
    expect(() => without.open(old, ctx)).toThrow(/unknown key id/);
  });

  it("refuses malformed keyrings", () => {
    expect(() => parseKeyring("")).toThrow(/no keys/);
    expect(() => parseKeyring(`k:${randomBytes(16).toString("base64")}`)).toThrow(/32 bytes/);
    expect(() => parseKeyring(`bad id:${key()}`)).toThrow(/key-id/);
    expect(() => parseKeyring(`a:${key()},a:${key()}`)).toThrow(/duplicate/);
  });
});
