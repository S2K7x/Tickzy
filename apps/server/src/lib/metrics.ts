import { createServer, type Server } from "node:http";
import type { FastifyInstance } from "fastify";
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/** Prometheus metrics (T-605, ADR-066). Labels are route patterns, queues and signals: never ids or customer data. */
export type Metrics = ReturnType<typeof createMetrics>;

export function createMetrics(labels: { role: string; release: string }) {
  const registry = new Registry();
  registry.setDefaultLabels(labels);
  collectDefaultMetrics({ register: registry });
  const http = new Histogram({
    name: "tickzy_http_request_duration_seconds", help: "Time to answer a request", labelNames: ["method", "route", "status"] as const,
    buckets: [0.01, 0.025, 0.05, 0.1, 0.15, 0.25, 0.5, 1, 2.5, 5, 10], registers: [registry],
  });
  const jobs = new Histogram({
    name: "tickzy_job_duration_seconds", help: "Time to run a background job", labelNames: ["queue", "outcome"] as const,
    buckets: [0.01, 0.05, 0.1, 0.5, 1, 5, 15, 60, 300], registers: [registry],
  });
  const signal = new Gauge({ name: "tickzy_health_signal", help: "What the service monitor measures (docs/operations/slo.md)", labelNames: ["signal"] as const, registers: [registry] });
  const alerting = new Gauge({ name: "tickzy_health_alerting", help: "1 while a signal is over its limit", labelNames: ["signal"] as const, registers: [registry] });
  const clientErrors = new Counter({ name: "tickzy_client_errors_total", help: "Errors reported by browsers", registers: [registry] });
  return { registry, http, jobs, signal, alerting, clientErrors };
}

export function registerHttpMetrics(app: FastifyInstance, metrics: Metrics): void {
  app.addHook("onResponse", async (req, reply) => {
    metrics.http.observe({ method: req.method, route: req.routeOptions.url ?? "unknown", status: `${Math.floor(reply.statusCode / 100)}xx` }, reply.elapsedTime / 1000);
  });
}

/** Served on a port of its own that no public service points at. */
export async function serveMetrics(metrics: Metrics, port: number, host = "0.0.0.0"): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/metrics") { res.writeHead(404).end(); return; }
    metrics.registry.metrics().then((body) => res.writeHead(200, { "content-type": metrics.registry.contentType }).end(body), () => res.writeHead(500).end());
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  return server;
}
