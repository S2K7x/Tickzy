import net from "node:net";

/**
 * Virus scanning for stored files (ADR-036, threat model §6.3). A scanner either answers clean/infected or throws
 * (the job retries with backoff and finally marks the file `error`). Signatures only — the separate download origin
 * and forced downloads are the controls for anything it misses.
 */
export type ScanResult = { clean: true } | { clean: false; signature: string };
export interface Scanner {
  readonly kind: "clamav";
  scan(bytes: Buffer): Promise<ScanResult>;
}

/**
 * ClamAV over the clamd TCP protocol: `zINSTREAM\0`, then chunks of `<uint32 big-endian length><data>`, then a zero
 * length; the reply is `stream: OK`, `stream: <signature> FOUND` or `... ERROR`. Files larger than clamd's
 * StreamMaxLength are refused by clamd (an ERROR reply → retry → `error` state), never reported clean.
 */
export function createClamdScanner(opts: { host: string; port: number; timeoutMs?: number; chunkBytes?: number }): Scanner {
  const chunk = opts.chunkBytes ?? 64 * 1024;
  return {
    kind: "clamav",
    scan(bytes) {
      return new Promise<ScanResult>((resolve, reject) => {
        const socket = net.createConnection({ host: opts.host, port: opts.port });
        let reply = "";
        let settled = false;
        const done = (fn: () => void) => { if (!settled) { settled = true; socket.destroy(); fn(); } };
        socket.setTimeout(opts.timeoutMs ?? 120_000, () => done(() => reject(new Error("clamd timed out"))));
        socket.on("error", (e) => done(() => reject(new Error(`clamd connection failed: ${e.message}`))));
        socket.on("data", (d) => { reply += d.toString("utf8"); if (reply.length > 4096) done(() => reject(new Error("clamd reply too long"))); });
        socket.on("end", () => done(() => {
          const line = reply.replace(/\0/g, "").trim();
          if (/^stream: OK$/.test(line)) return resolve({ clean: true });
          const found = /^stream: (.{1,200}) FOUND$/.exec(line);
          if (found) return resolve({ clean: false, signature: found[1]! });
          reject(new Error(`clamd: ${line.slice(0, 200) || "no reply"}`));
        }));
        socket.on("connect", () => {
          socket.write("zINSTREAM\0");
          for (let i = 0; i < bytes.length; i += chunk) {
            const part = bytes.subarray(i, i + chunk);
            const len = Buffer.alloc(4);
            len.writeUInt32BE(part.length);
            socket.write(len);
            socket.write(part);
          }
          socket.write(Buffer.alloc(4)); // zero-length chunk: end of stream
        });
      });
    },
  };
}

/**
 * Content type from the bytes (never from the sender's declaration). Only the raster formats we may display inline
 * are recognised precisely; everything else is a download.
 */
export function sniffType(bytes: Buffer): string {
  const b = bytes;
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (b.length >= 5 && b.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return "application/zip";
  return "application/octet-stream";
}

export const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
