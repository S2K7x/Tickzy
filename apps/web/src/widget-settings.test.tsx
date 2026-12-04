import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";

/** T-308a: Settings › Chat widget — create, edit origins, reveal/rotate the identity secret. */
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const session = { "GET /v1/auth/session": { status: 200, body: SIGNED_IN } };
const WIDGET = { id: "che_1", key: "wk_abcdefghijklmnopqrstuvwxyz", name: "Acme Cloud", greeting: "", allowed_origins: [], status: "active", created_at: "2026-12-04T10:00:00Z" };

describe("Settings › Chat widget", () => {
  it("creates the widget and shows the secret once; saves allowed websites", async () => {
    let widget: unknown = null;
    const calls = mockApi({ ...session,
      "GET /v1/channels/widget": () => ({ status: 200, body: { configured: true, widget } }),
      "POST /v1/channels/widget": () => { widget = WIDGET; return { status: 201, body: { ...WIDGET, secret: "s3cr3t-value" } }; },
      "PATCH /v1/channels/widget": { status: 200, body: WIDGET },
    } as never);
    await renderAt("/settings/widget");
    fireEvent.click(await screen.findByRole("button", { name: "Create chat widget" }));
    expect((await screen.findByLabelText("Identity secret")).textContent).toBe("s3cr3t-value");
    expect(screen.getByText(WIDGET.key)).toBeTruthy();
    expect(screen.getByText(/embeddable widget is not available on this server yet/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Allowed websites/), { target: { value: "https://app.globex.com\nhttp://localhost:4174, " } });
    fireEvent.click(screen.getByRole("button", { name: "Save widget" }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ name: "Acme Cloud", greeting: "", allowed_origins: ["https://app.globex.com", "http://localhost:4174"] }));
    expect(await screen.findByText("Widget saved.")).toBeTruthy();
  });

  it("the secret stays hidden until revealed; rotating needs confirmation", async () => {
    const calls = mockApi({ ...session,
      "GET /v1/channels/widget": { status: 200, body: { configured: true, widget: WIDGET } },
      "POST /v1/channels/widget/secret/reveal": { status: 200, body: { secret: "old-secret" } },
      "POST /v1/channels/widget/secret/rotate": { status: 200, body: { secret: "new-secret" } },
    } as never);
    await renderAt("/settings/widget");
    expect(screen.queryByLabelText("Identity secret")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Reveal secret" }));
    expect((await screen.findByLabelText("Identity secret")).textContent).toBe("old-secret");
    fireEvent.click(screen.getByRole("button", { name: "Create a new secret…" }));
    expect(calls.some((c) => c.url.endsWith("/rotate"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Confirm new secret" }));
    await vi.waitFor(() => expect(screen.getByLabelText("Identity secret").textContent).toBe("new-secret"));
  });

  it("shows the install snippet with the loader's integrity, and warns while no website is allowed", async () => {
    mockApi({ ...session, "GET /v1/channels/widget": { status: 200, body: { configured: true, widget: WIDGET,
      install: { loader_url: "https://widget.tickzy.test/widget/loader.v1.js", integrity: "sha384-abc" } } } } as never);
    await renderAt("/settings/widget");
    const snippet = await screen.findByLabelText("Install snippet");
    expect(snippet.textContent).toBe(`<script src="https://widget.tickzy.test/widget/loader.v1.js" data-tickzy-key="${WIDGET.key}"\n  integrity="sha384-abc" crossorigin="anonymous" async></script>`);
    expect(screen.getByRole("alert").textContent).toMatch(/Add at least one allowed website/);
    expect(screen.getByLabelText("Identify example").textContent).toContain("window.Tickzy.identify(");
  });

  it("says so honestly when the server cannot store widget secrets", async () => {
    mockApi({ ...session, "GET /v1/channels/widget": { status: 200, body: { configured: false, widget: null } } } as never);
    await renderAt("/settings/widget");
    expect(await screen.findByText(/chat widget is not available on this server yet/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create chat widget" })).toBeNull();
  });
});
