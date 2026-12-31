// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type React from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  useKnowledgeCollections,
  useKnowledgeDocuments,
  useKnowledgeJob,
  useKnowledgeJobs,
  useKnowledgeStats,
  useKnowledgeSummaries,
} from "../hooks/useKnowledge";

vi.mock("../lib/auth/useAuth", () => ({
  useAuth: () => ({ token: undefined, ready: true, isAuthenticated: true, role: "operator" }),
}));

/** Requested paths with query, without the BFF prefix. */
const calls: string[] = [];

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input, "http://localhost");
    calls.push(`${url.pathname.replace(/^\/api\/backend/, "")}${url.search}`);
    return Response.json({ tenantId: "tenant-a" });
  });
});
afterEach(() => vi.unstubAllGlobals());

function wrapper({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {children}
    </QueryClientProvider>
  );
}

describe("useKnowledge hooks", () => {
  test("leave tenant_id out when the tenant field is empty", async () => {
    const { result } = renderHook(() => useKnowledgeCollections({ tenantId: "  " }), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(calls).toEqual(["/monitoring/knowledge/collections"]);
  });

  test("send the entered tenant with every read", async () => {
    const { result } = renderHook(
      () => ({
        collections: useKnowledgeCollections({ tenantId: " tenant-a " }),
        stats: useKnowledgeStats({ tenantId: "tenant-a", limit: 50 }),
        jobs: useKnowledgeJobs({ tenantId: "tenant-a", limit: 50 }),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.jobs.isSuccess).toBe(true));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls.sort()).toEqual([
      "/monitoring/knowledge/collections?tenant_id=tenant-a",
      "/monitoring/knowledge/jobs?tenant_id=tenant-a&limit=50",
      "/monitoring/knowledge/stats?tenant_id=tenant-a&limit=50",
    ]);
  });

  test("documents and summaries wait for a collection, then page through it", async () => {
    let collection: string | null = null;
    const { result, rerender } = renderHook(
      () => ({
        documents: useKnowledgeDocuments({ collection, pathPrefix: "guides/", limit: 50, offset: 100 }),
        summaries: useKnowledgeSummaries({ collection, pathPrefix: "", limit: 50 }),
      }),
      { wrapper },
    );
    expect(result.current.documents.fetchStatus).toBe("idle");
    expect(calls).toEqual([]);
    collection = "handbook";
    rerender();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.sort()).toEqual([
      "/monitoring/knowledge/documents?collection=handbook&path_prefix=guides%2F&limit=50&offset=100",
      "/monitoring/knowledge/summaries?collection=handbook&limit=50",
    ]);
  });

  test("a job is read by its id only once one is selected", async () => {
    let jobId: string | null = null;
    const { rerender } = renderHook(() => useKnowledgeJob({ tenantId: "tenant-a", jobId }), { wrapper });
    expect(calls).toEqual([]);
    jobId = "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b";
    rerender();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toBe(
      "/monitoring/knowledge/jobs/3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b?tenant_id=tenant-a",
    );
  });

  test("a disabled read sends nothing", () => {
    renderHook(() => useKnowledgeStats({ enabled: false }), { wrapper });
    expect(calls).toEqual([]);
  });
});
