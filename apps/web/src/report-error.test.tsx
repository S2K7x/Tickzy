import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { createRootRoute, createRouter, createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { createAppRouter } from "./router.tsx";

afterEach(() => { vi.restoreAllMocks(); vi.resetModules(); });

/** T-605 (ADR-066): browser errors go to our own API, without the address' query, once each. */
describe("error reporting", () => {
  const spy = () => vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
  const bodies = (f: ReturnType<typeof spy>) => f.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));

  it("reports unhandled errors once, with the path only, and leaves out failed requests", async () => {
    const fetched = spy();
    const { reportError } = await import("./lib/report-error.ts");
    const { ApiError } = await import("./lib/api.ts");
    window.history.pushState({}, "", "/inbox?q=jane@customer.example#x");
    const err = new TypeError("boom");
    err.stack = "render@https://app.test/assets/index.js:10:5\n@https://app.test/assets/index.js:20:6";
    reportError(err);
    reportError(err);
    reportError(new ApiError(500, "internal", "Request failed"));
    expect(fetched.mock.calls.map(([url]) => url)).toEqual(["/v1/client-errors"]);
    expect(bodies(fetched)).toEqual([{ type: "TypeError", message: "boom", path: "/inbox",
      stack: "    at render (https://app.test/assets/index.js:10:5)\n    at <anonymous> (https://app.test/assets/index.js:20:6)" }]);
  });

  it("stops after five different errors", async () => {
    const fetched = spy();
    const { reportError } = await import("./lib/report-error.ts");
    for (let i = 0; i < 9; i++) reportError(new Error(`e${i}`));
    expect(fetched).toHaveBeenCalledTimes(5);
  });

  it("a screen that fails to render says so and offers a reload", async () => {
    const fetched = spy();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { defaultErrorComponent, defaultOnCatch } = createAppRouter(createMemoryHistory()).options;
    const Broken = (): React.JSX.Element => { throw new Error("broken screen"); };
    const router = createRouter({ routeTree: createRootRoute({ component: Broken }), defaultErrorComponent, defaultOnCatch, history: createMemoryHistory({ initialEntries: ["/"] }) });
    render(<RouterProvider router={router as never} />);
    expect((await screen.findByRole("alert")).textContent).toContain("Something went wrong on this page.");
    expect(screen.getByRole("button", { name: "Reload the page" })).toBeTruthy();
    expect(bodies(fetched).some((b) => b.message === "broken screen")).toBe(true);
  });
});
