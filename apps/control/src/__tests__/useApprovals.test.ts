// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { renderHook, waitFor } from "@testing-library/react";
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { useApprovals } from "../hooks/useApprovals";

describe("useApprovals", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  test("fetches the pending queue", async () => {
    const pending = [
      {
        id: "a",
        executionId: "e",
        nodeId: "n",
        tool: "x/y",
        args: {},
        requestedAt: "now",
      },
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, json: async () => ({ pending }) });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() =>
      useApprovals({
        baseUrl: "http://x/monitoring/approvals",
        intervalMs: 100000,
      }),
    );

    await waitFor(() => expect(result.current.pending).toHaveLength(1));
    expect(result.current.pending[0]!.tool).toBe("x/y");
  });

  test("resolve POSTs the decision to the right url", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ pending: [] }) }) // initial poll
      .mockResolvedValue({ ok: true, json: async () => ({}) }); // resolve + refresh
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() =>
      useApprovals({
        baseUrl: "http://x/monitoring/approvals",
        intervalMs: 100000,
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const ok = await result.current.resolve("ap-1", true, { by: "alice" });
    expect(ok.ok).toBe(true);

    const postCall = fetchMock.mock.calls.find(
      (c) => (c[1] as RequestInit | undefined)?.method === "POST",
    );
    expect(postCall).toBeDefined();
    expect(postCall![0]).toContain("/monitoring/approvals/ap-1");
    expect(JSON.parse((postCall![1] as RequestInit).body as string)).toEqual({
      approved: true,
      by: "alice",
    });
  });

  test("approving a signed request asks for the key; a cancelled key sends nothing", async () => {
    const pending = [
      {
        id: "a",
        executionId: "e",
        nodeId: "n",
        tool: "x/y",
        args: {},
        requestedAt: "now",
        signing: { challenge: "AQID", rpId: "x", credentialIds: ["BAUG"] },
      },
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({ pending }) });
    vi.stubGlobal("fetch", fetchMock);
    const bytes = (...b: number[]) => new Uint8Array(b).buffer;
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error("cancelled"))
      .mockResolvedValueOnce({
        rawId: bytes(4, 5, 6),
        response: {
          authenticatorData: bytes(1),
          clientDataJSON: bytes(2),
          signature: bytes(251, 255),
        },
      });
    vi.stubGlobal("navigator", { ...navigator, credentials: { get } });

    const { result } = renderHook(() =>
      useApprovals({ baseUrl: "http://x/monitoring/approvals", intervalMs: 100000 }),
    );
    await waitFor(() => expect(result.current.pending).toHaveLength(1));
    const posts = () =>
      fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "POST");

    expect(await result.current.resolve("a", true)).toEqual({ ok: false, unsigned: true });
    expect(posts()).toHaveLength(0);

    expect((await result.current.resolve("a", true)).ok).toBe(true);
    const init = posts()[0]?.[1] as RequestInit | undefined;
    expect(JSON.parse(String(init?.body)).signature).toEqual({
      credentialId: "BAUG",
      authenticatorData: "AQ",
      clientDataJSON: "Ag",
      signature: "-_8",
    });
    expect(Array.from(get.mock.calls[0]?.[0].publicKey.challenge)).toEqual([1, 2, 3]);

    await result.current.resolve("a", false);
    expect(get).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  test("surfaces fetch errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue({ ok: false, status: 401, json: async () => ({}) }),
    );
    const { result } = renderHook(() =>
      useApprovals({
        baseUrl: "http://x/monitoring/approvals",
        intervalMs: 100000,
      }),
    );
    await waitFor(() => expect(result.current.error).toBe("HTTP 401"));
  });
});
