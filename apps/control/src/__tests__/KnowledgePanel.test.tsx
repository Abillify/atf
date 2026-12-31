// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  KnowledgePanel,
  type KnowledgePanelProps,
  type KnowledgeQueryView,
} from "../components/KnowledgePanel";
import { ControlApiError } from "../lib/control-api";
import { LocaleProvider } from "../lib/i18n";
import { setActiveLocale } from "../lib/i18n/format";
import type {
  KnowledgeCollection,
  KnowledgeJob,
  KnowledgeJobsResponse,
} from "../types/knowledge";

afterEach(() => setActiveLocale("en"));

const pending = <T,>(): KnowledgeQueryView<T> => ({ data: undefined, error: null });
const loaded = <T,>(data: T): KnowledgeQueryView<T> => ({ data, error: null });
const failed = <T,>(status: number, message: string): KnowledgeQueryView<T> => ({
  data: undefined,
  error: new ControlApiError(message, new Response(null, { status })),
});

const COLLECTION: KnowledgeCollection = {
  collection: "handbook",
  table: "vs_handbook",
  ftsLanguage: "english",
  sparseEnabled: false,
  sparseVocabSize: null,
  quantization: "none",
  vectorSize: 1024,
  embeddingModel: "embed-model",
  embeddingModelRevision: null,
  indexBuildVersion: null,
  indexAlgorithm: "hnsw",
  indexParameters: null,
  created: "2026-10-01T10:00:00Z",
  updatedAt: "2026-10-02T10:00:00Z",
  totalDocs: 12,
  totalChunks: 340,
  allowedUsers: [],
  allowedGroups: [],
};

const JOB: KnowledgeJob = {
  jobId: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b",
  reference: "handbook.pdf",
  status: "processing",
  pageCount: 40,
  warnings: ["page 3 is empty"],
  progress: { pages: { done: 10, total: 40, failed: 1 } },
  createdAt: "2026-10-03T08:00:00Z",
};

const JOBS: KnowledgeJobsResponse = {
  tenantId: "tenant-a",
  jobs: [JOB, { ...JOB, jobId: "9b1c2d3e-0000-4000-8000-000000000002", reference: "faq.pdf", status: "completed" }],
  total: 2,
  limit: 50,
  offset: 0,
  summary: {
    total: 2,
    byStatus: { processing: 1, completed: 1 },
    pausedByReason: {},
    active: 1,
    waiting: 0,
    tokensUsed: 1234,
    costUsd: 0.5,
    activePages: null,
    oldestWaitingAt: null,
    generatedAt: "2026-10-03T09:00:00Z",
  },
};

function props(over: Partial<KnowledgePanelProps> = {}): KnowledgePanelProps {
  return {
    tab: "collections",
    onTabChange: vi.fn(),
    tenantId: "",
    onTenantChange: vi.fn(),
    collections: pending(),
    collection: null,
    onSelectCollection: vi.fn(),
    documents: pending(),
    summaries: pending(),
    pathPrefix: "",
    onPathPrefixChange: vi.fn(),
    pageSize: 50,
    offset: 0,
    onOffsetChange: vi.fn(),
    jobs: pending(),
    jobId: null,
    onSelectJob: vi.fn(),
    job: pending(),
    stats: pending(),
    ...over,
  };
}

describe("KnowledgePanel", () => {
  test("lists collections and opens one", () => {
    const onSelectCollection = vi.fn();
    render(
      <KnowledgePanel
        {...props({
          collections: loaded({ tenantId: "tenant-a", collections: [COLLECTION] }),
          onSelectCollection,
        })}
      />,
    );
    expect(screen.getByText("Search collections of tenant tenant-a")).toBeInTheDocument();
    expect(screen.getByText("340")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show the documents of handbook" }));
    expect(onSelectCollection).toHaveBeenCalledWith("handbook");
  });

  test("passes the entered tenant to the page", () => {
    const onTenantChange = vi.fn();
    render(<KnowledgePanel {...props({ onTenantChange })} />);
    fireEvent.change(screen.getByLabelText("Tenant"), { target: { value: " tenant-a " } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onTenantChange).toHaveBeenCalledWith("tenant-a");
  });

  test("an unconfigured runtime is an empty state, not an error", () => {
    render(
      <KnowledgePanel
        {...props({
          collections: failed(503, "knowledge view is not configured (KNOWLEDGE_SEARCH_URL)"),
        })}
      />,
    );
    expect(screen.getByText("The knowledge view is not configured on the runtime.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("a missing tenant asks for one", () => {
    render(
      <KnowledgePanel
        {...props({
          tab: "jobs",
          jobs: failed(400, "tenant_id is required: a knowledge read always targets exactly one tenant"),
        })}
      />,
    );
    expect(screen.getByText("Enter a tenant")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("other failures are load errors", () => {
    render(
      <KnowledgePanel {...props({ tab: "stats", stats: failed(502, "upstream request failed") })} />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("upstream request failed");
  });

  test("documents tab shows folders, documents, paging and summaries", () => {
    const onOffsetChange = vi.fn();
    const onPathPrefixChange = vi.fn();
    render(
      <KnowledgePanel
        {...props({
          tab: "documents",
          collection: "handbook",
          collections: loaded({ tenantId: "tenant-a", collections: [COLLECTION] }),
          documents: loaded({
            tenantId: "tenant-a",
            documents: [
              {
                reference: "guides/handbook.pdf",
                title: "Handbook",
                link: null,
                source: null,
                chunks: 30,
                size: 2048,
                modified: "2026-10-01T10:00:00Z",
              },
            ],
            total: 120,
            folders: [{ path: "guides/", documents: 3, chunks: 90, subfolderCount: 0, subfolders: [] }],
            files: 1,
          }),
          summaries: loaded({
            tenantId: "tenant-a",
            summaries: [
              {
                reference: "guides/handbook.pdf",
                title: "Handbook",
                link: null,
                summary: "How the team works.",
                isSummary: true,
                modified: "2026-10-01T10:00:00Z",
              },
            ],
            total: 1,
          }),
          onOffsetChange,
          onPathPrefixChange,
        })}
      />,
    );
    expect(screen.getByText("guides/handbook.pdf")).toBeInTheDocument();
    expect(screen.getByText("1–1 of 120")).toBeInTheDocument();
    expect(screen.getByText("How the team works.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(onOffsetChange).toHaveBeenCalledWith(50);
    fireEvent.click(screen.getByRole("button", { name: "Show the documents in guides/" }));
    expect(onPathPrefixChange).toHaveBeenCalledWith("guides/");
  });

  test("documents tab asks for a collection first", () => {
    render(<KnowledgePanel {...props({ tab: "documents" })} />);
    expect(screen.getByText("Select a collection to see its documents.")).toBeInTheDocument();
  });

  test("jobs tab shows the queue and the selected job", () => {
    const onSelectJob = vi.fn();
    const { rerender } = render(<KnowledgePanel {...props({ tab: "jobs", jobs: loaded(JOBS), onSelectJob })} />);
    expect(screen.getByText("1,234")).toBeInTheDocument();
    expect(screen.getByText("Latest 2 of 2 extraction jobs")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show the job for handbook.pdf" }));
    expect(onSelectJob).toHaveBeenCalledWith(JOB.jobId);
    rerender(
      <KnowledgePanel
        {...props({
          tab: "jobs",
          jobs: loaded(JOBS),
          onSelectJob,
          jobId: JOB.jobId,
          job: loaded({ tenantId: "tenant-a", job: JOB }),
        })}
      />,
    );
    const details = screen.getByRole("region", { name: "Job details" });
    expect(details).toHaveTextContent(JOB.jobId);
    expect(details).toHaveTextContent("10 of 40 done, 1 failed");
    expect(details).toHaveTextContent("page 3 is empty");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onSelectJob).toHaveBeenCalledWith(null);
  });

  test("stats tab renders ingest and search statistics", () => {
    render(
      <KnowledgePanel
        {...props({
          tab: "stats",
          stats: loaded({
            tenantId: "tenant-a",
            stats: {
              limit: 50,
              offset: 0,
              ingest_stats: [
                {
                  tenant_id: "tenant-a",
                  collection: "handbook",
                  operation: "insert",
                  reference: "handbook.pdf",
                  timestamp: "2026-10-01T10:00:00Z",
                  duration_ms: 420,
                  chunks_processed: 30,
                },
              ],
              search_stats: [
                {
                  tenant_id: "tenant-a",
                  collection: "handbook",
                  query: null,
                  query_hash: "abc123",
                  timestamp: "2026-10-01T11:00:00Z",
                  duration_ms: 35,
                  results_count: 8,
                  hybrid_search: true,
                  reranked: false,
                },
              ],
            },
          }),
        })}
      />,
    );
    expect(screen.getByText("Recent ingests")).toBeInTheDocument();
    expect(screen.getByText("abc123")).toBeInTheDocument();
    expect(screen.getByText("420 ms")).toBeInTheDocument();
  });

  test("stats tab says when nothing is recorded", () => {
    render(
      <KnowledgePanel
        {...props({ tab: "stats", stats: loaded({ tenantId: "tenant-a", stats: { limit: 50, offset: 0 } }) })}
      />,
    );
    expect(screen.getByText("No ingest or search statistics recorded yet.")).toBeInTheDocument();
  });

  test("renders in German under the German locale", () => {
    render(
      <LocaleProvider initialLocale="de">
        <KnowledgePanel {...props({ tab: "jobs", jobs: loaded(JOBS) })} />
      </LocaleProvider>,
    );
    expect(screen.getByRole("tab", { name: "Extraktionsjobs" })).toBeInTheDocument();
    expect(screen.getByText("abgeschlossen")).toBeInTheDocument();
  });
});
