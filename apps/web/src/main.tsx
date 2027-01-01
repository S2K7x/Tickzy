// Must stay the first import: configures zod before any schema exists (no eval probe under the CSP, ADR-029).
import "@tickzy/shared/strict-csp";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createAppRouter } from "./router.tsx";
import { installErrorReporting } from "./lib/report-error.ts";
import "@fontsource-variable/inter";
import "./styles.css";

installErrorReporting();
const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: 1 } } });
const router = createAppRouter();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
