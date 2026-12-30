import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api.ts";

/** Knowledge sources (T-504a API, T-504b screen; FR-8.1, ADR-063): websites Tickzy reads for the AI. */
export type Visibility = "public" | "internal";
export interface KnowledgeProblem { url: string; reason: string; message: string }
export interface KnowledgeSource {
  id: string; kind: "website"; name: string; url: string; visibility: Visibility;
  status: "pending" | "syncing" | "ready" | "failed";
  error: { code: string; message: string } | null;
  /** False while it is being read; true again if that run died. */
  can_sync: boolean;
  documents: number; last_synced_at: string | null;
  last_run: { pages_read: number; pages_skipped: number; stopped: "page_limit" | "time_limit" | "text_limit" | "site_unavailable" | null; problems: KnowledgeProblem[] } | null;
  created_at: string;
}
export interface KnowledgeDocument { id: string; url: string; title: string; characters: number; passages: number; changed_at: string; fetched_at: string }

export const READING_REFRESH_MS = 3_000;
/** What the list shows: a run that died is neither being read nor done. */
export type SourceState = "waiting" | "reading" | "interrupted" | "ready" | "failed";
export function sourceState(s: Pick<KnowledgeSource, "status" | "can_sync">): SourceState {
  if (s.status === "ready" || s.status === "failed") return s.status;
  if (s.can_sync) return "interrupted";
  return s.status === "pending" ? "waiting" : "reading";
}
const inProgress = (s: KnowledgeSource) => ["waiting", "reading"].includes(sourceState(s));

const key = (ws: string | null) => ["knowledge", ws] as const;
const base = "/v1/knowledge/sources";

export function useKnowledgeSources(ws: string | null, enabled: boolean) {
  return useQuery({
    queryKey: [...key(ws), "sources"],
    queryFn: () => api<{ data: KnowledgeSource[]; limit: number }>(base, { workspaceId: ws }),
    enabled: enabled && !!ws,
    // Reading a site is not announced over realtime: look often while one is being read, now and then otherwise.
    refetchInterval: (q) => (q.state.data?.data.some(inProgress) ? READING_REFRESH_MS : 60_000),
  });
}

/** The pages read from a source. Looked up again whenever a run ends, and with every page count seen on the way. */
export function useKnowledgeDocuments(ws: string | null, source: KnowledgeSource) {
  return useInfiniteQuery({
    queryKey: [...key(ws), "documents", source.id, source.status, source.last_synced_at, source.documents],
    queryFn: ({ pageParam }) => api<{ data: KnowledgeDocument[]; next_cursor: string | null }>(`${base}/${source.id}/documents?limit=50${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`, { workspaceId: ws }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    enabled: !!ws,
    placeholderData: keepPreviousData,
  });
}

export function useKnowledgeMutations(ws: string | null) {
  const qc = useQueryClient();
  // Also after a refusal: somebody else may have removed the source or started a run.
  const onSettled = () => qc.invalidateQueries({ queryKey: [...key(ws), "sources"] });
  return {
    create: useMutation({ mutationFn: (body: { url: string; name?: string; visibility: Visibility }) => api<KnowledgeSource>(base, { method: "POST", body, workspaceId: ws }), onSettled }),
    update: useMutation({ mutationFn: ({ id, ...body }: { id: string; name: string; visibility: Visibility }) => api<KnowledgeSource>(`${base}/${id}`, { method: "PATCH", body, workspaceId: ws }), onSettled }),
    remove: useMutation({ mutationFn: (id: string) => api(`${base}/${id}`, { method: "DELETE", workspaceId: ws }), onSettled }),
    sync: useMutation({ mutationFn: (id: string) => api<KnowledgeSource>(`${base}/${id}/sync`, { method: "POST", workspaceId: ws }), onSettled }),
  };
}

/** People type "docs.acme.com"; the API wants the full address. A scheme that was typed is left for the API to judge. */
export const withScheme = (text: string) => { const t = text.trim(); return !t || t.includes("://") ? t : `https://${t}`; };
