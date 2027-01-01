/* global __ENV */
// k6 (TEST-7, NFR-1/2): people working in the app while customers' emails arrive. Run by scripts/load-test.sh.
import http from "k6/http";
import encoding from "k6/encoding";
import { check } from "k6";
import exec from "k6/execution";

const APP = "https://app.tickzy.test:8443";
const { cookie, workspace, address } = JSON.parse(__ENV.STATE);
const SECONDS = Number(__ENV.SECONDS), READS = Number(__ENV.READS), EMAILS = Number(__ENV.EMAILS);
const api = { headers: { cookie, "tickzy-workspace": workspace } };
const hook = { headers: { "content-type": "application/json", authorization: `Basic ${encoding.b64encode("postmark-inbound:rehearsal-inbound-password-000")}` }, tags: { name: "email webhook" } };

export const options = {
  scenarios: {
    people: { executor: "constant-arrival-rate", exec: "read", rate: READS, timeUnit: "1s", duration: `${SECONDS}s`, preAllocatedVUs: 50, maxVUs: 200 },
    emails: { executor: "constant-arrival-rate", exec: "email", rate: EMAILS, timeUnit: "1s", duration: `${SECONDS}s`, preAllocatedVUs: 20, maxVUs: 100 },
  },
  summaryTrendStats: ["med", "p(95)", "p(99)", "max"],
  thresholds: {
    "http_req_duration{kind:read}": ["p(95)<150"], // NFR-1
    "http_req_duration{kind:search}": ["p(95)<300"], // FR-3.8
    "http_req_duration{scenario:emails}": ["p(95)<500"],
    checks: ["rate==1"], dropped_iterations: ["count==0"],
    ...Object.fromEntries(["list", "issue", "timeline", "stats", "search", "reports"].map((n) => [`http_req_duration{name:${n}}`, ["max>=0"]])),
  },
};

const VIEWS = ["", "?status=triage", "?status=waiting_on_us&sort=newest", "?limit=50"];
export function read() {
  const i = exec.scenario.iterationInTest, pick = i % 20, n = 1001 + ((i * 7919) % 20000);
  const [name, path] = pick < 8 ? ["list", `/v1/issues${VIEWS[i % VIEWS.length]}`] : pick < 12 ? ["issue", `/v1/issues/REH-${n}`] : pick < 15 ? ["timeline", `/v1/issues/REH-${n}/timeline`]
    : pick < 17 ? ["stats", "/v1/issues/stats"] : pick < 19 ? ["search", `/v1/search?q=${["signature", "billing%20is:open", "timeout%20priority:urgent", "webhook"][i % 4]}`] : ["reports", "/v1/analytics/overview"];
  const res = http.get(APP + path, { ...api, tags: { name, kind: name === "search" ? "search" : "read" } });
  check(res, { "answered 200": (r) => r.status === 200 });
}

export function email() {
  const i = exec.scenario.iterationInTest;
  // Every tenth delivery repeats the one before, as providers do after a timeout; every third is a reply in a thread.
  const n = i % 10 === 9 ? i - 1 : i, root = n % 3 === 2 ? n - 2 : n;
  const id = (x) => `<load-${x}@customer.example>`;
  const body = {
    MessageID: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, From: `c${root}@customer.example`, FromFull: { Email: `c${root}@customer.example`, Name: `Customer ${root}` },
    To: address, ToFull: [{ Email: address, Name: "", MailboxHash: "" }], OriginalRecipient: address, Subject: `${root === n ? "" : "Re: "}Load ${root}`, TextBody: `Message ${n}`, HtmlBody: "", StrippedTextReply: "",
    Date: new Date().toUTCString(), Attachments: [], Headers: [{ Name: "Message-ID", Value: id(n) }, ...(root === n ? [] : [{ Name: "In-Reply-To", Value: id(root) }, { Name: "References", Value: id(root) }])],
  };
  const res = http.post(`${APP}/ingest/email`, JSON.stringify(body), hook);
  check(res, { "webhook accepted": (r) => r.status === 200 });
}
