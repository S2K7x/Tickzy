import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { schema, withWorkspace, type Tx } from "@tickzy/db";
import { buildApp } from "../../app.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createPostmarkClient } from "../../lib/postmark.ts";
import { createDeliveryRegistry } from "../messages/delivery.ts";
import { deliverPendingMessage } from "../messages/service.ts";
import { recordInboundMessage } from "../messages/inbound.ts";
import type { StoredInboundEvent } from "../ingest/channel.ts";
import { postmarkInboundChannel } from "./inbound-channel.ts";
import { emailDeliveryAdapter } from "./outbound-adapter.ts";

/** T-303b-2b (ADR-058): unblocking the address of an undelivered reply, against a fake Postmark with a suppression list. */
const TOKEN = "server-token-0123456789";
const blocked = new Map<string, string>(); // address → SuppressionReason
const calls: { method: string; url: string; token: unknown; body: { Suppressions?: { EmailAddress: string }[] } }[] = [];
let outage = 0;
let dumpDelay = 0;
let refusal = 406;
let deleteStatus = "Deleted";
let fake: http.Server;
let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance; let without: FastifyInstance;
let channels: ReturnType<typeof createDeliveryRegistry>;
let alice: string; let bob: string; let ws: string; let other: string; let endpointId: string; let otherEndpoint: string;
let n = 0;
const webhooks = postmarkInboundChannel({ inboundDomain: "in.test", username: "u", password: "p" });

const inWs = <T>(fn: (tx: Tx) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const post = (url: string, payload?: object, who = alice, w = ws, on = app) => on.inject({ method: "POST", url, headers: auth(who, w), ...(payload ? { payload } : {}) });
const unblock = (id: string, who = alice, w = ws, on = app) => post(`/v1/messages/${id}/unblock-recipient`, undefined, who, w, on);
const message = async (id: string, w = ws) => (await inWs((tx) => tx.select().from(schema.messages).where(eq(schema.messages.id, id)), w))[0]!;
const audits = async (w = ws) => (await t.owner.query("SELECT actor_id, target_type, target_id, metadata FROM audit_log WHERE action = 'email_recipient.unblocked' AND workspace_id = $1 ORDER BY id", [w])).rows;
const deliver = (id: string, w = ws) => deliverPendingMessage(t.database.db, channels, { workspaceId: w, messageId: id, retryCount: 0 });
/** A reply to a customer at this address, delivered by the worker. */
async function replyTo(address: string, w = ws) {
  const { issueId } = await inWs((tx) => recordInboundMessage(tx, w, { channel: "email", threadKey: `t-${++n}`, endpointId: w === ws ? endpointId : otherEndpoint, externalId: `<in${n}@c>`, sender: { kind: "email", key: address, name: "Hank" }, body: "Help" }), w);
  const r = await post(`/v1/issues/${issueId}/messages`, { body: "On it", visibility: "public" }, alice, w);
  expect(r.statusCode, r.body).toBe(201);
  const id = r.json().id as string;
  return { id, issueId, state: await deliver(id, w) };
}
const bounce = async (id: string, over: Record<string, unknown> = {}) => {
  const pm = (await message(id)).providerMessageId;
  await inWs((tx) => webhooks.process(tx, { workspaceId: ws, endpointId: null, providerEventId: `e${++n}`, payload: { RecordType: "Bounce", MessageID: pm, Type: "HardBounce", ...over } } as unknown as StoredInboundEvent));
};

beforeAll(async () => {
  fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      const url = new URL(req.url!, "http://x");
      const send = (status: number, j: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
      if (url.pathname === "/email") {
        return blocked.has(body.To) ? send(422, { ErrorCode: refusal, Message: "inactive" }) : send(200, { MessageID: `pm-${++n}`, ErrorCode: 0 });
      }
      calls.push({ method: req.method!, url: req.url!, token: req.headers["x-postmark-server-token"], body });
      if (outage) return send(outage, { ErrorCode: 100, Message: "Maintenance", Suppressions: [] });
      if (url.pathname === "/message-streams/outbound/suppressions/dump") {
        const want = url.searchParams.get("EmailAddress")!;
        // Also answers with a neighbour, so the client must match the address itself.
        const answer = { Suppressions: [{ EmailAddress: `x${want}`, SuppressionReason: "SpamComplaint" }, ...(blocked.has(want) ? [{ EmailAddress: want.toUpperCase(), SuppressionReason: blocked.get(want), Origin: "Recipient" }] : [])] };
        return void setTimeout(() => send(200, answer), dumpDelay);
      }
      if (url.pathname === "/message-streams/outbound/suppressions/delete") {
        const [a] = body.Suppressions;
        if (deleteStatus === "Deleted") blocked.delete(a.EmailAddress);
        return send(200, { Suppressions: [{ EmailAddress: a.EmailAddress, Status: deleteStatus, Message: null }] });
      }
      return send(404, {});
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const client = createPostmarkClient({ serverToken: TOKEN, baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}` });
  t = await setupTestApp();
  channels = createDeliveryRegistry([emailDeliveryAdapter({ db: t.database.db, client, fromAddress: "support@mail.test", inboundDomain: "in.test" })]);
  const deps = { config: { ...testConfig, INBOUND_EMAIL_DOMAIN: "in.test" }, database: t.database, email: t.email };
  app = await buildApp({ ...deps, channels, suppressions: client });
  without = await buildApp(deps);
  alice = await t.createUser("alice@example.com");
  bob = await t.createUser("bob@example.com");
  const mk = async (slug: string, p: string) => (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: p } })).json().id as string;
  ws = await mk("acme", "ACME"); other = await mk("other", "OTH");
  await t.owner.query("INSERT INTO memberships (id, workspace_id, user_id, role) VALUES ('mem_01JD00000000000000000000BB', $1, $2, 'agent')", [ws, bob]);
  endpointId = (await post("/v1/channels/email/addresses", { name: "Support" })).json().id;
  otherEndpoint = (await post("/v1/channels/email/addresses", { name: "Support" }, alice, other)).json().id;
});
beforeEach(() => { blocked.clear(); calls.length = 0; outage = 0; deleteStatus = "Deleted"; dumpDelay = 0; refusal = 406; });
afterAll(async () => { await app.close(); await without.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); });

describe("a blocked recipient", () => {
  it("refused by Postmark: an admin unblocks the address, it is audited, and the reply can be sent again", async () => {
    blocked.set("hank@globex.com", "HardBounce");
    const m = await replyTo("hank@globex.com");
    expect(m.state).toBe("failed");
    expect((await message(m.id)).meta).toMatchObject({ blocked_recipient: "hank@globex.com" });
    const r = await unblock(m.id);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ message_id: m.id, unblocked: true });
    expect(calls.map((c) => [c.method, c.url, c.token])).toEqual([
      ["GET", "/message-streams/outbound/suppressions/dump?EmailAddress=hank%40globex.com", TOKEN],
      ["POST", "/message-streams/outbound/suppressions/delete", TOKEN]]);
    expect(calls[1]!.body).toEqual({ Suppressions: [{ EmailAddress: "hank@globex.com" }] });
    const after = await message(m.id);
    expect(after.deliveryState).toBe("failed"); // unblocking sends nothing by itself
    expect(after.meta).not.toHaveProperty("blocked_recipient");
    expect(after.meta.recipient_unblocked_at).toEqual(expect.any(String));
    const [a] = await audits();
    expect(a).toMatchObject({ actor_id: alice, target_type: "contact_identity", metadata: { message_id: m.id } });
    expect(JSON.stringify(a)).not.toContain("hank@");
    expect((await t.owner.query("SELECT payload FROM outbox WHERE type = 'message.recipient_unblocked'")).rows).toEqual([{ payload: { message_id: m.id, issue_id: m.issueId } }]);
    expect((await post(`/v1/messages/${m.id}/retry`, undefined, bob)).statusCode).toBe(200);
    expect(await deliver(m.id)).toBe("sent");
    expect((await message(m.id)).meta).not.toHaveProperty("recipient_unblocked_at");

    // Bounces again within the week: not a second time, whichever reply it is asked through.
    await bounce(m.id, { Email: "Hank@Globex.com", Inactive: true });
    expect((await message(m.id)).meta).toMatchObject({ blocked_recipient: "hank@globex.com" });
    blocked.set("hank@globex.com", "HardBounce");
    const again = await unblock(m.id);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.message).toMatch(/last 7 days/);
    expect(blocked.has("hank@globex.com")).toBe(true);
    await t.owner.query("UPDATE audit_log SET created_at = now() - interval '7 days 1 minute' WHERE action = 'email_recipient.unblocked'");
    expect((await unblock(m.id)).statusCode).toBe(200);
    expect(await audits()).toHaveLength(2);
  });

  it("two admins at once: one unblock, one audit entry", async () => {
    blocked.set("race@globex.com", "HardBounce");
    const [a, b] = [await replyTo("race@globex.com"), await replyTo("race@globex.com")];
    const before = (await audits()).length;
    dumpDelay = 200; // long enough for both to be told "blocked" if they did not take turns
    const rs = await Promise.all([unblock(a.id), unblock(b.id)]);
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200]); // the second finds the address working
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(await audits()).toHaveLength(before + 1);
  });

  it.each(["SpamComplaint", "ManualSuppression", "SomethingNew"])("%s is never lifted, and the answer does not say why", async (reason) => {
    const address = `${reason.toLowerCase()}@globex.com`;
    blocked.set(address, reason);
    const m = await replyTo(address);
    const r = await unblock(m.id);
    expect(r.statusCode).toBe(409);
    expect(r.json().error.message).toBe("This address cannot be unblocked. Ask the customer for another address or contact them another way.");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect((await message(m.id)).meta).toMatchObject({ blocked_recipient: address });
  });

  it("Postmark refuses or is down: nothing is recorded and it can be tried again", async () => {
    blocked.set("later@globex.com", "HardBounce");
    const m = await replyTo("later@globex.com");
    const before = (await audits()).length;
    deleteStatus = "Failed";
    expect((await unblock(m.id)).statusCode).toBe(409);
    outage = 503;
    expect((await unblock(m.id)).statusCode).toBe(500); // not read as "no longer blocked"
    expect((await message(m.id)).meta).toMatchObject({ blocked_recipient: "later@globex.com" });
    expect(await audits()).toHaveLength(before);
    outage = 0; deleteStatus = "Deleted";
    expect((await unblock(m.id)).statusCode).toBe(200);
  });

  it("an address that works again already needs no unblocking and leaves no audit entry", async () => {
    blocked.set("fixed@globex.com", "HardBounce");
    const m = await replyTo("fixed@globex.com");
    blocked.clear();
    const before = (await audits()).length;
    expect((await unblock(m.id)).statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    expect(await audits()).toHaveLength(before);
  });
});

describe("what a workspace may ask", () => {
  it("only admins, only their own workspace's replies", async () => {
    blocked.set("own@globex.com", "HardBounce");
    const m = await replyTo("own@globex.com");
    const theirs = await replyTo("own@globex.com", other);
    expect((await unblock(m.id, bob)).statusCode).toBe(403);
    expect((await unblock(m.id, alice, other)).statusCode).toBe(404);
    expect((await unblock(theirs.id)).statusCode).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("only a failed reply whose address was refused: Postmark is not asked otherwise", async () => {
    const m = await replyTo("fine@globex.com");
    expect(m.state).toBe("sent");
    expect((await unblock(m.id)).statusCode).toBe(409);
    await bounce(m.id, { Type: "SoftBounce", Email: "fine@globex.com", Inactive: false });
    expect((await message(m.id)).deliveryState).toBe("failed");
    expect((await unblock(m.id)).statusCode).toBe(409);
    // Sent again and waiting: the earlier refusal is no longer a reason.
    await t.owner.query(`UPDATE messages SET delivery_state = 'pending', meta = meta || '{"blocked_recipient":"fine@globex.com"}' WHERE id = $1`, [m.id]);
    expect((await unblock(m.id)).statusCode).toBe(409);
    expect(calls).toHaveLength(0);
  });

  it("not once the address belongs to no contact here, and not without Postmark", async () => {
    blocked.set("moved@globex.com", "HardBounce");
    const m = await replyTo("moved@globex.com");
    expect((await unblock(m.id, alice, ws, without)).json().error.message).toMatch(/cannot be managed on this server/);
    await t.owner.query("DELETE FROM contact_identities WHERE external_key = 'moved@globex.com' AND workspace_id = $1", [ws]);
    expect((await unblock(m.id)).json().error.message).toMatch(/no longer belongs/);
    expect(calls).toHaveLength(0);
  });

  it("another refusal (invalid address) is not a blocked address; sending again forgets the block of the last attempt", async () => {
    blocked.set("odd@globex.com", "HardBounce");
    refusal = 300;
    const m = await replyTo("odd@globex.com");
    expect((await message(m.id)).meta).not.toHaveProperty("blocked_recipient");
    refusal = 406;
    const b = await replyTo("odd@globex.com");
    expect((await message(b.id)).meta).toHaveProperty("blocked_recipient");
    expect((await post(`/v1/messages/${b.id}/retry`)).statusCode).toBe(200);
    expect((await message(b.id)).meta).not.toHaveProperty("blocked_recipient");
  });

  it("a reply cannot be sent again on a channel nothing delivers: it stays failed", async () => {
    blocked.set("off@globex.com", "HardBounce");
    const m = await replyTo("off@globex.com");
    expect((await post(`/v1/messages/${m.id}/retry`, undefined, alice, ws, without)).statusCode).toBe(409);
    expect((await message(m.id)).deliveryState).toBe("failed");
  });
});
