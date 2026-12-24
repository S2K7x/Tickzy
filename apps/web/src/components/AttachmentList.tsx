import type { Attachment } from "../lib/issues.ts";

/**
 * A message's files (ADR-036): each says exactly what happened to it. Only files the server linked (scanned clean, or
 * unscanned in development) can be downloaded; the link points at the separate files origin and always downloads.
 */
export function AttachmentList({ files }: { files: Attachment[] }) {
  if (!files.length) return null;
  return (
    <ul aria-label="Attachments" className="flex max-w-[85%] flex-wrap gap-1.5">
      {files.map((f) => (
        <li key={f.id} className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 rounded-lg border border-line bg-surface px-2 py-1 text-[12px]">
          {f.download_url ? (
            <a href={f.download_url} rel="noopener noreferrer" className="max-w-full truncate font-medium text-fg underline underline-offset-2" title={`Download ${f.name}`}>{f.name}</a>
          ) : (
            <span className="max-w-full truncate font-medium text-fg">{f.name}</span>
          )}
          {f.size > 0 && <span className="shrink-0 text-muted">{formatSize(f.size)}</span>}
          <State file={f} />
        </li>
      ))}
    </ul>
  );
}

function State({ file: f }: { file: Attachment }) {
  switch (f.state) {
    case "clean": return null;
    case "importing": return <span className="shrink-0 text-muted">Importing from Slack…</span>;
    case "pending": return <span className="shrink-0 text-muted">Scanning for viruses…</span>;
    case "unscanned": return <span className="shrink-0 font-semibold text-warn" title="This server has no virus scanner configured (development only).">Not virus-scanned</span>;
    case "infected": return <span className="shrink-0 font-semibold text-danger" title={f.detail ?? undefined}>Blocked: malware detected</span>;
    case "error": return <span className="shrink-0 font-semibold text-danger" title={f.detail ?? undefined}>Not available: could not be virus-scanned</span>;
    case "not_stored": return <span className="min-w-0 break-words text-muted" title={f.detail ?? undefined}>Not imported{f.detail ? `: ${f.detail}` : ""}</span>;
  }
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
