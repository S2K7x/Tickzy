/**
 * Time-window grouping for Slack ingestion (ADR-042, Plain's published rule): a top-level customer message joins the
 * channel's latest conversation when that conversation's last message is from the customer side (the team has not
 * replied yet) and arrived within 2 hours for the same person or 1 hour for someone else. Pure; times in seconds.
 */
export const SAME_PERSON_WINDOW_S = 2 * 60 * 60;
export const OTHER_PERSON_WINDOW_S = 60 * 60;

export interface LastMessage { fromTeam: boolean; sameSender: boolean; atSeconds: number }

export function joinsGroup(last: LastMessage | null, nowSeconds: number): boolean {
  if (!last || last.fromTeam) return false;
  const gap = nowSeconds - last.atSeconds;
  if (gap < 0) return true; // out-of-order delivery of an earlier message: keep it with its neighbours
  return gap <= (last.sameSender ? SAME_PERSON_WINDOW_S : OTHER_PERSON_WINDOW_S);
}

/** Seconds of a Slack ts ("1700000000.000100"), or null. */
export const tsSeconds = (ts: string | null | undefined): number | null => {
  const n = ts ? Number(ts.split(".")[0]) : NaN;
  return Number.isFinite(n) ? n : null;
};
