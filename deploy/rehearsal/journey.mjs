/* global console, process, fetch, setTimeout, Buffer, crypto */
/* eslint-disable security/detect-non-literal-fs-filename -- the operator names the session file */
// What a new customer does first, through the real front door (TLS, proxy, cookies) against the rehearsal stack:
// sign in by email → workspace → issue → a customer's email becomes an issue (webhook → queue → worker) → reply → export.
// node journey.mjs new        creates it all and prints the session to stdout as JSON
// node journey.mjs erase FILE  erases the customer who wrote (data protection)
// node journey.mjs check FILE [erased]  signs in with that session again and finds everything (after an update, a rollback, a restore)
import { readFileSync } from "node:fs";

const APP = "https://app.tickzy.test:8443";
const [mode, file, erased] = process.argv.slice(2);
const fail = (msg) => { console.error(`FAIL ${msg}`); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); console.error(`PASS ${msg}`); };
let cookie = "", workspace = "";
const call = async (method, path, body, headers = {}) => {
  const res = await fetch(APP + path, { method, headers: { origin: APP, ...(cookie ? { cookie } : {}), ...(workspace ? { "tickzy-workspace": workspace } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const set = res.headers.getSetCookie().find((c) => c.includes("session"));
  if (set) cookie = set.split(";")[0];
  const text = await res.text();
  return { status: res.status, cookie: set, body: /^[[{]/.test(text) ? JSON.parse(text) : text };
};
const until = async (what, probe) => {
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) { const v = await probe(); if (v) return v; }
  return fail(`${what}: not within 30 s`);
};
const sent = () => fetch("http://postmark:8025/sent").then((r) => r.json());

if (mode === "new") {
  const stamp = Date.now().toString(36), email = `founder-${stamp}@example.com`;
  ok((await call("POST", "/v1/auth/magic-link", { email })).status === 202, "asked for a sign-in link");
  const link = await until("sign-in email", async () => (await sent()).find((m) => m.To === email)?.TextBody.match(/https:\/\/\S+#token=(\S+)/));
  ok(link[0].startsWith(`${APP}/auth/verify#token=`), "the email links to the app");
  const verify = await call("POST", "/v1/auth/magic-link/verify", { token: link[1] });
  ok(verify.status === 200 && verify.cookie && ["HttpOnly", "Secure", "SameSite=Lax"].every((a) => verify.cookie.includes(a)), "signed in; the session cookie is HttpOnly, Secure and SameSite=Lax");
  const ws = await call("POST", "/v1/workspaces", { name: "Rehearsal Co", slug: `re-${stamp}`, issue_prefix: "REH" });
  ok(ws.status === 201, "created a workspace");
  workspace = ws.body.id;
  const issue = await call("POST", "/v1/issues", { title: "First issue" });
  ok(issue.status === 201, "created an issue");
  const created = await call("POST", "/v1/channels/email/addresses", { name: "Support" });
  ok(created.status === 201 && created.body.address.endsWith("@inbound.tickzy.test"), "created a forwarding address");
  const address = created.body.address;
  // As the provider calls it: no cookie, no Origin.
  const hook = await fetch(`${APP}/ingest/email`, { method: "POST", headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from("postmark-inbound:rehearsal-inbound-password-000").toString("base64")}` }, body: JSON.stringify({
    MessageID: crypto.randomUUID(), From: "jane@customer.example", FromFull: { Email: "jane@customer.example", Name: "Jane" }, To: address, ToFull: [{ Email: address, Name: "", MailboxHash: "" }], OriginalRecipient: address,
    Subject: "Exports are broken", TextBody: "We cannot export since this morning.", HtmlBody: "", StrippedTextReply: "", Date: new Date().toUTCString(), Attachments: [],
    Headers: [{ Name: "Message-ID", Value: `<${stamp}@customer.example>` }],
  }) });
  ok(hook.status === 200, "a customer's email was accepted");
  const inbound = await until("the email becomes an issue", async () => (await call("GET", "/v1/issues?q=Exports")).body.data?.[0]);
  ok(inbound.title === "Exports are broken", "the worker turned it into an issue");
  ok((await call("POST", `/v1/issues/${inbound.id}/messages`, { body: "Looking into it", visibility: "public" })).status === 201, "answered it");
  await until("the answer is sent", async () => (await sent()).some((m) => /jane@customer\.example/.test(m.To) && /Looking into it/.test(m.TextBody)));
  ok(true, "the customer got the answer by email");
  console.log(JSON.stringify({ cookie, workspace, address, issues: 2 }));
} else if (mode === "erase") {
  ({ cookie, workspace } = JSON.parse(readFileSync(file, "utf8")));
  const jane = (await call("GET", "/v1/contacts?q=jane")).body.data;
  ok(jane.length === 1, "found the customer's contact");
  ok((await call("POST", `/v1/contacts/${jane[0].id}/erase`, { confirm: true })).status === 200, "erased that person");
  ok((await call("GET", "/v1/contacts?q=jane")).body.data.length === 0, "the person is gone");
} else {
  const saved = JSON.parse(readFileSync(file, "utf8"));
  ({ cookie, workspace } = saved);
  const issues = await call("GET", "/v1/issues");
  ok(issues.status === 200, "still signed in");
  ok(issues.body.data.length === saved.issues && issues.body.data.some((i) => i.title === "Exports are broken") === !erased, `all ${saved.issues} issues are there${erased ? ", without the erased person's words" : ""}`);
}
