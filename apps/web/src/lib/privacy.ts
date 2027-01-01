import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Workspace } from "./api.ts";
import type { Contact } from "./accounts.ts";

/** Data & privacy (T-608, ADR-064): export, erasure of one person, deletion of the workspace. Admins only (the API enforces it). */
export const workspaceKey = (ws: string | null) => ["workspace", ws] as const;

export function useWorkspaceDetails(ws: string | null) {
  return useQuery({ queryKey: workspaceKey(ws), queryFn: () => api<Workspace>("/v1/workspaces/current", { workspaceId: ws }), enabled: !!ws, staleTime: 60_000 });
}

/** A plain link, so the browser writes the file to disk while it downloads, whatever its size. */
export const workspaceExportUrl = (ws: string) => `/v1/workspaces/current/export?workspace_id=${encodeURIComponent(ws)}`;

export function usePeopleSearch(ws: string | null, q: string) {
  return useQuery({
    queryKey: ["people", ws, q],
    queryFn: () => api<{ data: Contact[]; next_cursor: string | null }>(`/v1/contacts?limit=10&q=${encodeURIComponent(q)}`, { workspaceId: ws }),
    enabled: !!ws && q.length >= 2,
  });
}

export interface ErasureResult { messages: number; files: number; issues: number; identities: number; events: number }

export function usePrivacyMutations(ws: string | null) {
  const qc = useQueryClient();
  return {
    exportPerson: useMutation({ mutationFn: (id: string) => api<Record<string, unknown>>(`/v1/contacts/${encodeURIComponent(id)}/export`, { workspaceId: ws }) }),
    erasePerson: useMutation({
      mutationFn: (id: string) => api<ErasureResult>(`/v1/contacts/${encodeURIComponent(id)}/erase`, { method: "POST", body: { confirm: true }, workspaceId: ws }),
      // Their name and words are on many screens: nothing cached may show them again.
      onSuccess: () => { qc.removeQueries({ predicate: (query) => query.queryKey[0] !== "session" && query.queryKey[0] !== "people", type: "inactive" }); void qc.invalidateQueries({ queryKey: ["people", ws] }); },
    }),
    requestDeletion: useMutation({
      mutationFn: (confirmName: string) => api<{ requested_at: string; delete_after: string }>("/v1/workspaces/current/deletion", { method: "POST", body: { confirm_name: confirmName }, workspaceId: ws }),
      onSuccess: () => qc.invalidateQueries({ queryKey: workspaceKey(ws) }),
    }),
    cancelDeletion: useMutation({
      mutationFn: () => api("/v1/workspaces/current/deletion", { method: "DELETE", workspaceId: ws }),
      onSuccess: () => qc.invalidateQueries({ queryKey: workspaceKey(ws) }),
    }),
  };
}

export const longDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

/** Saves text the app already holds as a file. */
export function saveFile(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
