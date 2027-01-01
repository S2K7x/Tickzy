import { PgBoss } from "pg-boss";
import type pg from "pg";

/** Executes SQL on a specific connection — lets a job be enqueued inside the caller's transaction. */
export interface SqlExecutor {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface SendOptions {
  /** Enqueue inside this transaction (atomic with the caller's writes). */
  tx?: SqlExecutor;
  /** Deterministic job id (UUID). A second send with the same id is ignored. */
  id?: string;
  startAfter?: Date | number;
  singletonKey?: string;
  retryLimit?: number;
}

export interface JobContext<T> {
  id: string;
  queue: string;
  data: T;
  retryCount: number;
}

export type JobHandler<T> = (job: JobContext<T>) => Promise<void>;

/** Retries per job after the first attempt (exponential backoff from 5 s). Consumers use it to detect the final attempt. */
export const QUEUE_RETRY_LIMIT = 5;

/** The only queue API the rest of the code base may use (ADR-007): pg-boss stays swappable. */
export interface JobQueue {
  start(): Promise<void>;
  stop(): Promise<void>;
  ensureQueue(name: string): Promise<void>;
  send<T extends object>(queue: string, data: T, opts?: SendOptions): Promise<string | null>;
  work<T>(queue: string, handler: JobHandler<T>, opts?: { concurrency?: number; pollSeconds?: number }): Promise<void>;
  /** There is work in this queue: this process's workers look now instead of at their next poll. */
  wake(queue: string): void;
}

export interface QueueObserver {
  log(msg: string, fields: Record<string, unknown>, level: "warn" | "error"): void;
  /** A job ended; `seconds` is how long it ran. */
  ran?(queue: string, outcome: "done" | "failed", seconds: number): void;
}

export function createPgBossQueue(connectionString: string, observer?: QueueObserver): JobQueue {
  const boss = new PgBoss({ connectionString, schema: "pgboss", supervise: true, schedule: false });
  const created = new Set<string>();
  const workerIds = new Map<string, string[]>();
  const log: QueueObserver["log"] = observer?.log ?? ((msg, fields) => console.error(msg, fields));
  boss.on("error", (err: unknown) => log("job queue error", { err }, "error"));

  return {
    async start() {
      await boss.start();
    },
    async stop() {
      await boss.stop({ graceful: true, timeout: 10_000 });
    },
    async ensureQueue(name) {
      if (created.has(name)) return;
      // A job whose worker died (no sign of life for 30 s) goes to another one; without this it waits 15 minutes.
      const options = { retryLimit: QUEUE_RETRY_LIMIT, retryDelay: 5, retryBackoff: true, heartbeatSeconds: 30 };
      await boss.createQueue(name, options);
      await boss.updateQueue(name, options);
      created.add(name);
    },
    async send(queue, data, opts = {}) {
      return boss.send(queue, data, {
        ...(opts.id ? { id: opts.id } : {}),
        ...(opts.startAfter !== undefined ? { startAfter: opts.startAfter instanceof Date ? opts.startAfter : new Date(opts.startAfter) } : {}),
        ...(opts.singletonKey ? { singletonKey: opts.singletonKey } : {}),
        ...(opts.retryLimit !== undefined ? { retryLimit: opts.retryLimit } : {}),
        ...(opts.tx ? { db: { executeSql: (text: string, values?: unknown[]) => opts.tx!.query(text, values) as Promise<{ rows: unknown[] }> } } : {}),
      });
    },
    async work<T>(queue: string, handler: JobHandler<T>, opts: { concurrency?: number; pollSeconds?: number } = {}) {
      await this.ensureQueue(queue);
      const workers = Math.max(1, opts.concurrency ?? 1);
      const ids: string[] = [];
      workerIds.set(queue, ids);
      for (let i = 0; i < workers; i++) {
        const id: string = await boss.work<T>(queue, { batchSize: 1, pollingIntervalSeconds: opts.pollSeconds ?? 2 }, async (jobs) => {
          for (const job of jobs) {
            const started = performance.now();
            try {
              await handler({ id: job.id, queue, data: job.data, retryCount: job.retryCount });
              observer?.ran?.(queue, "done", (performance.now() - started) / 1000);
            } catch (err) {
              // pg-boss only records it in its own table. Retries are normal; giving up is not.
              const last = job.retryCount >= QUEUE_RETRY_LIMIT;
              log(last ? "job failed for good" : "job failed, will be retried", { err, queue, job_id: job.id, attempt: job.retryCount + 1 }, last ? "error" : "warn");
              observer?.ran?.(queue, "failed", (performance.now() - started) / 1000);
              throw err;
            }
          }
          // Look for the next job at once: waiting for the next poll after every job would cap each worker at one job
          // per poll, whatever the backlog (found by the load test, ADR-066). An empty look goes back to polling.
          boss.notifyWorker(id);
        });
        ids.push(id);
      }
    },
    wake(queue) {
      for (const id of workerIds.get(queue) ?? []) boss.notifyWorker(id);
    },
  };
}

export type { pg };
