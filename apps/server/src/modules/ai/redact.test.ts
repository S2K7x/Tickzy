import { describe, expect, it } from "vitest";
import { redactSecrets } from "./redact.ts";

// Built at runtime so the repository's secret scan has nothing to find.
const x = (n: number) => "a1B2".repeat(Math.ceil(n / 4)).slice(0, n);
const dashes = "-".repeat(5);

describe("redactSecrets", () => {
  it.each([
    ["sk" + "-ant-" + x(30), "api key"], ["sk" + "_live_" + x(24), "api key"], ["tkz" + "_live_" + x(26) + "." + x(30), "api key"], ["whsec" + "_" + x(32), "api key"],
    ["gh" + "p_" + x(36), "api key"], ["xox" + "b-" + x(30), "api key"], ["AK" + "IA" + "ABCDEFGH12345678", "api key"], ["AI" + "za" + x(35), "api key"],
    ["ey" + "J" + x(20) + "." + x(20) + "." + x(20), "token"], ["4111 1111 1111 1111", "card number"], ["5555-5555-5555-4444", "card number"], ["378282246310005", "card number"],
  ])("removes %s", (secret, kind) => {
    expect(redactSecrets(`before ${secret} after`)).toBe(`before [removed: ${kind}] after`);
  });

  it("removes private keys, also cut-off ones", () => {
    const line = (edge: string) => `${dashes}${edge} RSA PRIVATE KEY${dashes}`;
    const begin = line("BEGIN"); const end = line("END");
    expect(redactSecrets(`a\n${begin}\n${x(60)}\n${end}\nb`)).toBe("a\n[removed: private key]\nb");
    expect(redactSecrets(`a\n${begin}\n${x(60)}`)).toBe("a\n[removed: private key]");
  });

  it("removes labelled secrets and credentials but keeps what they were", () => {
    expect(redactSecrets("password: hunter22, user: ana")).toBe("password: [removed: secret], user: ana");
    expect(redactSecrets('{"api_key": "abc def"}')).toBe('{"api_key": [removed: secret]}');
    expect(redactSecrets(`Authorization: Bearer ${x(24)}`)).toBe("Authorization: Bearer [removed: credential]");
  });

  it("finds a card number next to other digits, and every one of several", () => {
    expect(redactSecrets("4111 1111 1111 1111 12 27")).toBe("[removed: card number] 12 27");
    expect(redactSecrets("99 4111 1111 1111 1111")).toBe("99 [removed: card number]");
    expect(redactSecrets("4111 1111 1111 1111 5555 5555 5555 4444")).toBe("[removed: card number] [removed: card number]");
  });

  it("leaves ordinary support text alone", () => {
    const text = "Order 4111111111111112 from +33 6 12 34 56 78 on 2026-12-25 10:30; basic internationalization-troubleshooting; ACME-1042, iss_01HZX. Mail ana@example.com";
    expect(redactSecrets(text)).toBe(text);
  });

  it("stays fast on hostile input", () => {
    const t0 = performance.now();
    for (const s of ["1 ".repeat(45_000), "4".repeat(90_000), `${dashes}BEGIN `.repeat(8_000), "password".repeat(11_000), "eyJ".repeat(30_000), "Bearer ".repeat(12_000), "sk-".repeat(30_000)]) redactSecrets(s);
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
});
