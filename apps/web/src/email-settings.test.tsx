import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";

/** T-303b-1: Settings › Email — forwarding addresses and the sending domain with its DNS records. */
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const pending: Record<string, unknown> & { dns_records: Record<string, unknown>[] } = {
  id: "sdm_1", domain: "acme-example.com", from_address: "help@acme-example.com", status: "pending", last_checked_at: null, verified_at: null, created_at: "2026-12-01T10:00:00Z",
  dns_records: [
    { type: "TXT", host: "2026pm._domainkey.acme-example.com", value: "k=rsa;p=PENDING", purpose: "dkim", verified: false },
    { type: "CNAME", host: "pm-bounces.acme-example.com", value: "pm.mtasv.net", purpose: "return_path", verified: false },
  ],
};
const base = {
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/channels/email/addresses": { status: 200, body: { inbound_domain: "inbound.tickzy.test", data: [{ id: "che_1", address: "acme-x7k2p@inbound.tickzy.test", name: "Support", status: "active", created_at: "2026-12-01T09:00:00Z" }] } },
};

describe("Settings › Email", () => {
  it("shows the forwarding address and the DNS records to publish; checking DNS reports the result", async () => {
    let domain: Record<string, unknown> = pending;
    const calls = mockApi({
      ...base,
      "GET /v1/channels/email/sending-domain": () => ({ status: 200, body: { configured: true, domain } }),
      "POST /v1/channels/email/sending-domain/verify": () => {
        domain = { ...pending, status: "verified", verified_at: "2026-12-01T10:05:00Z", last_checked_at: "2026-12-01T10:05:00Z", dns_records: pending.dns_records.map((r, i) => ({ ...r, verified: i === 0 })) };
        return { status: 200, body: domain };
      },
    } as never);
    await renderAt("/settings/email");
    expect(await screen.findByText("acme-x7k2p@inbound.tickzy.test")).toBeTruthy();
    const records = await screen.findByRole("list", { name: "DNS records" });
    expect(within(records).getByText("2026pm._domainkey.acme-example.com")).toBeTruthy();
    expect(within(records).getByText("pm.mtasv.net")).toBeTruthy();
    expect(screen.getByText("Waiting for DNS")).toBeTruthy();
    expect(screen.getByText(/Once verified, replies will be sent from/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check DNS records" }));
    expect(await screen.findByText("Verified: replies now come from your domain.")).toBeTruthy();
    expect(await screen.findByText(/Replies are sent from/)).toBeTruthy();
    expect(calls.some((c) => c.method === "POST" && c.url === "/v1/channels/email/sending-domain/verify")).toBe(true);
    const results = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
  });

  it("adding a domain sends the domain and address; not-configured servers say so honestly", async () => {
    const calls = mockApi({
      ...base,
      "GET /v1/channels/email/sending-domain": { status: 200, body: { configured: true, domain: null } },
      "POST /v1/channels/email/sending-domain": { status: 201, body: pending },
    } as never);
    await renderAt("/settings/email");
    fireEvent.change(await screen.findByLabelText("Your domain"), { target: { value: "acme-example.com" } });
    fireEvent.change(screen.getByLabelText("Send as"), { target: { value: "help" } });
    fireEvent.click(screen.getByRole("button", { name: "Add domain" }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "POST")?.body).toEqual({ domain: "acme-example.com", from_local_part: "help" }));
    cleanup();
    vi.unstubAllGlobals();
    mockApi({
      ...base,
      "GET /v1/channels/email/addresses": { status: 200, body: { inbound_domain: null, data: [] } },
      "GET /v1/channels/email/sending-domain": { status: 200, body: { configured: false, domain: null } },
    } as never);
    await renderAt("/settings/email");
    expect(await screen.findByText(/Receiving email is not set up on this server yet/)).toBeTruthy();
    expect(await screen.findByText(/Custom sending domains are not available on this server yet/)).toBeTruthy();
  });

  it("is admin-only", async () => {
    mockApi({ "GET /v1/auth/session": { status: 200, body: { ...SIGNED_IN, workspaces: [{ ...SIGNED_IN.workspaces[0]!, role: "agent" }] } } } as never);
    await renderAt("/settings/email");
    expect(await screen.findByText("Only admins can manage email addresses and sending domains.")).toBeTruthy();
  });
});
