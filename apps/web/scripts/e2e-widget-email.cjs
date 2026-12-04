// Real-stack check of T-308c (widget email fallback, ADR-043): a verified visitor who is away gets the team's reply by
// email (console transport → server log), one who has the chat open does not, an anonymous visitor never does, and the
// unsubscribe link works (confirmation first). Server env as e2e-widget-embed.cjs plus WIDGET_EMAIL_DELAY_SECONDS=10.
// Usage: node scripts/e2e-widget-email.cjs <server-log-path> <screenshot-dir>
const fs = require("fs");
const path = require("path");
const { chromium, BASE, createHostSite, createRun } = require("./e2e-lib.cjs");
const [logPath, shots] = process.argv.slice(2);
const { check, axeCheck, logSize, signUpWithWorkspace, finish } = createRun(logPath);
const RUN = Date.now().toString(36);
const state = { snippet: "", secret: "" };
const site = createHostSite(state);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Reply emails ("New reply/replies from …") written to the log after `mark`. */
const replyEmails = (mark) => fs.readFileSync(logPath, "utf8").slice(mark).split("[dev email] ").slice(1).filter((e) => /subject="New repl/.test(e));

(async () => {
  await new Promise((r) => site.listen(4174, "127.0.0.1", r));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const app = await ctx.newPage();
  await signUpWithWorkspace(app, `wmail-${RUN}@example.com`, "Acme Cloud", `wmail-${RUN}`);
  await app.goto(`${BASE}/settings/widget`);
  await app.getByRole("button", { name: "Create chat widget" }).click();
  state.secret = (await app.getByLabel("Identity secret").textContent()).trim();
  await app.getByLabel(/Allowed websites/).fill("http://localhost:4174");
  await app.getByRole("button", { name: "Save widget" }).click();
  await app.getByText("Widget saved.").waitFor();
  state.snippet = (await app.getByLabel("Install snippet").textContent()).trim();

  const user = `u${RUN}`;
  const host = await ctx.newPage();
  await host.goto(`http://localhost:4174/?user=${user}`);
  const frame = host.frameLocator('iframe[title="Chat with us"]');
  await frame.getByRole("button", { name: "Open chat" }).click();
  await frame.getByLabel("Message").fill("Email: invoice is missing");
  await frame.getByLabel("Message").press("Enter");
  await frame.getByRole("log", { name: "Conversation" }).getByText("Email: invoice is missing").waitFor();
  await frame.getByLabel("Message").press("Escape"); // the visitor closes the chat and goes on working

  async function agentReply(text) {
    await app.goto(`${BASE}/inbox`);
    await app.getByText("Email: invoice is missing").first().click({ timeout: 20000 });
    await app.getByLabel("Reply to the customer").fill(text);
    await app.getByRole("button", { name: "Send" }).click();
    await app.getByRole("list", { name: "Timeline" }).getByText(text).waitFor();
  }
  // 1. Away → emailed to the verified address after the delay.
  let mark = logSize();
  await agentReply("We re-sent the invoice.");
  let emails = [];
  for (let i = 0; i < 40 && !emails.length; i++) { await wait(1000); emails = replyEmails(mark); }
  const mail = emails[0] ?? "";
  check(mail.startsWith(`to=${user}@globex.example subject="New reply from Acme Cloud"`) && mail.includes("We re-sent the invoice."), "an unseen reply is emailed to the host-verified address");
  check(emails.length === 1, `exactly one email (${emails.length})`);
  const unsubscribe = /(http:\/\/widget\.localhost:3000\/widget\/unsubscribe\?\S+)/.exec(mail)?.[1];
  check(!!unsubscribe, "the email carries an unsubscribe link on the widget origin");

  // 2. Chat open (seen) → no email.
  await frame.getByRole("button", { name: "Open chat" }).click();
  mark = logSize();
  await agentReply("Here is the PDF link.");
  await frame.getByText("Here is the PDF link.").waitFor({ timeout: 15000 });
  await wait(16000);
  check(replyEmails(mark).length === 0, "a reply seen in the open chat is not emailed");
  await frame.getByLabel("Message").press("Escape");

  // 3. Anonymous visitor: never emailed.
  const anon = await (await browser.newContext()).newPage();
  await anon.goto("http://localhost:4174/");
  const af = anon.frameLocator('iframe[title="Chat with us"]');
  await af.getByRole("button", { name: "Open chat" }).click();
  await af.getByLabel("Message").fill("Anon: hello");
  await af.getByLabel("Message").press("Enter");
  await af.getByRole("log", { name: "Conversation" }).getByText("Anon: hello").waitFor();
  await af.getByLabel("Message").press("Escape");
  mark = logSize();
  await app.goto(`${BASE}/inbox`);
  await app.getByText("Anon: hello").first().click({ timeout: 20000 });
  await app.getByLabel("Reply to the customer").fill("Hi anonymous visitor");
  await app.getByRole("button", { name: "Send" }).click();
  await app.getByRole("list", { name: "Timeline" }).getByText("Hi anonymous visitor").waitFor();
  await wait(16000);
  check(replyEmails(mark).length === 0, "an anonymous visitor is never emailed");

  // 4. Unsubscribe: the link asks first; the button stops further emails.
  const unsub = await ctx.newPage();
  await unsub.goto(unsubscribe);
  await unsub.getByRole("heading", { name: "Stop emails about this chat?" }).waitFor();
  await axeCheck(unsub, "unsubscribe page (light)");
  await unsub.emulateMedia({ colorScheme: "dark" });
  await axeCheck(unsub, "unsubscribe page (dark, incl. contrast)");
  await unsub.screenshot({ path: path.join(shots, "widget-unsubscribe-dark.png") });
  await unsub.getByRole("button", { name: "Stop emails" }).click();
  await unsub.getByText("You will no longer get emails about this chat.").waitFor();
  check(true, "unsubscribe confirmed");
  mark = logSize();
  await agentReply("One more update.");
  await wait(16000);
  check(replyEmails(mark).length === 0, "after unsubscribing, no more emails");
  await browser.close();
  site.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
