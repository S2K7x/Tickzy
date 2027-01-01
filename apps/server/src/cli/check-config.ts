import { loadConfig } from "../config.ts";

/**
 * Release step (ADR-065): stops a deploy whose configuration the server would refuse, before anything is replaced,
 * and says which optional parts are off. Prints names only, never values.
 */
try {
  const c = loadConfig();
  const off = [
    !c.WEB_DIR && "web app (WEB_DIR)",
    !c.INBOUND_EMAIL_DOMAIN && "inbound email (INBOUND_EMAIL_DOMAIN, POSTMARK_INBOUND_*)",
    !c.POSTMARK_ACCOUNT_TOKEN && "custom sending domains (POSTMARK_ACCOUNT_TOKEN)",
    c.ATTACHMENT_STORAGE === "none" && "attachments (ATTACHMENT_STORAGE, S3_*, FILES_*)",
    !c.WIDGET_ORIGIN && "chat widget (WIDGET_ORIGIN)",
    !c.SLACK_CLIENT_ID && "Slack (SLACK_*)",
    !c.GOOGLE_CLIENT_ID && "Google sign-in",
    !c.MICROSOFT_CLIENT_ID && "Microsoft sign-in",
    c.AI_PROVIDER === "none" && "AI (AI_PROVIDER)",
  ].filter(Boolean);
  console.log(`configuration is valid (${c.NODE_ENV}, release ${c.RELEASE}); off: ${off.join("; ") || "nothing"}`);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
