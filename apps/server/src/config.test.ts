import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";

describe("config", () => {
  const base = { DATABASE_URL: "postgres://u:p@localhost:5432/db" };
  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.PORT).toBe(3000);
    expect(c.AUTH_DEV_MODE).toBe(false);
  });
  it("refuses dev auth in production", () => {
    expect(() => loadConfig({ ...base, NODE_ENV: "production", AUTH_DEV_MODE: "true" })).toThrow(/AUTH_DEV_MODE/);
  });
  it("production needs its public https address, a well-formed error-tracking DSN and metrics off the public port (T-605/606)", () => {
    const prod = { ...base, NODE_ENV: "production", EMAIL_TRANSPORT: "postmark", POSTMARK_SERVER_TOKEN: "0123456789", EMAIL_FROM_ADDRESS: "a@example.com", APP_ORIGIN: "https://app.example.com" };
    expect(loadConfig(prod).RELEASE).toBe("dev");
    expect(() => loadConfig({ ...prod, APP_ORIGIN: undefined })).toThrow(/APP_ORIGIN must be set/);
    expect(() => loadConfig({ ...prod, APP_ORIGIN: "http://app.example.com" })).toThrow(/APP_ORIGIN must be set/);
    expect(loadConfig({ ...prod, SENTRY_DSN: "https://abc@o1.ingest.example.com/42" }).SENTRY_DSN).toBeTruthy();
    expect(() => loadConfig({ ...prod, SENTRY_DSN: "https://o1.ingest.example.com/42" })).toThrow(/SENTRY_DSN/);
    expect(() => loadConfig({ ...prod, METRICS_PORT: "3000" })).toThrow(/METRICS_PORT/);
  });
  it("requires a database url", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });

  it("AI: off by default, needs a key, and never fake or plain http in production (T-501a)", () => {
    const dev = { DATABASE_URL: "postgres://tickzy_app:x@localhost:5432/x" };
    expect(loadConfig(dev)).toMatchObject({ AI_PROVIDER: "none", AI_MAX_MONTHLY_CAP_USD: 100 });
    expect(() => loadConfig({ ...dev, AI_PROVIDER: "anthropic" })).toThrow(/ANTHROPIC_API_KEY/);
    expect(loadConfig({ ...dev, AI_PROVIDER: "fake" }).AI_PROVIDER).toBe("fake");
    expect(() => loadConfig({ ...dev, NODE_ENV: "production", AI_PROVIDER: "fake" })).toThrow(/fake AI provider/);
    expect(() => loadConfig({ ...dev, NODE_ENV: "production", ANTHROPIC_API_URL: "http://ai.example.com" })).toThrow(/ANTHROPIC_API_URL must use https/);
  });
});
