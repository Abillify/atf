// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { FlowIfcProofDialog } from "../components/FlowIfcProofDialog";
import type { IfcProof } from "../types/ifc";

// A proof as the runtime route serves it (ADR 0077, WS23-T14): one violated
// sink with a witness path, one declassified sink, signed.
const PROOF: IfcProof = {
  schema: "atf.ifc-proof/1",
  flowId: "demo-flow",
  flowDigest: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
  policyDigest: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
  toolInventoryDigest: "sha256:3333333333333333333333333333333333333333333333333333333333333333",
  forbiddenClasses: ["personal", "sensitive"],
  verdict: "violated",
  sinks: [
    {
      nodeId: "answer",
      sink: { kind: "tool", ref: "crm/update" },
      reachingClasses: ["personal"],
      status: "violated",
      witness: ["input", "node:retrieve", "edge:retrieve->answer", "node:answer", "tool:crm/update"],
    },
    {
      nodeId: "notify",
      sink: { kind: "provider", ref: "openai/gpt" },
      reachingClasses: ["personal"],
      status: "declassified",
      declassifiedBy: { kind: "approval", ref: "approve-personal-egress" },
    },
  ],
  assumptions: ["tool crm/update has no annotations: treated as egress"],
  runtimePreconditions: ["tool allowlist enforced per node"],
  createdAt: "2026-12-19T10:00:00.000Z",
  signature: { alg: "EdDSA", kid: "evidence-2026", sig: "aaa" },
};

function mockProofFetch(response: (url: string, init?: RequestInit) => Promise<Response>) {
  const fn = vi.fn(response);
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("FlowIfcProofDialog", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.unstubAllGlobals());

  test("renders nothing while no flow is selected", () => {
    const { container } = render(
      <FlowIfcProofDialog flowId={null} onClose={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  test("fetches the proof and shows verdict, sinks, witness and signature", async () => {
    const fetchMock = mockProofFetch(async () =>
      Response.json(PROOF, { headers: { "Content-Type": "application/json" } }),
    );
    render(<FlowIfcProofDialog flowId="demo-flow" token="tok" onClose={vi.fn()} />);
    // verdict badge + the violated sink's status badge
    await waitFor(() => expect(screen.getAllByText("violated").length).toBe(2));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/admin/flows/demo-flow/ifc-proof");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok");
    // verdict + forbidden classes ("personal" appears as a forbidden-class
    // badge and again in the two sinks' reaching classes)
    expect(screen.getAllByText("personal").length).toBeGreaterThanOrEqual(2);
    // sink rows
    expect(screen.getByText("tool:crm/update")).toBeInTheDocument();
    expect(screen.getByText("provider:openai/gpt")).toBeInTheDocument();
    // witness path is rendered as an arrow chain
    expect(screen.getByText(/node:retrieve → edge:retrieve->answer/)).toBeInTheDocument();
    // declassification annotation
    expect(screen.getByText(/declassified by approval: approve-personal-egress/)).toBeInTheDocument();
    // signed indicator carries the key id
    expect(screen.getByText(/Signed with key evidence-2026/)).toBeInTheDocument();
    // assumptions and runtime preconditions
    expect(screen.getByText("tool crm/update has no annotations: treated as egress")).toBeInTheDocument();
    expect(screen.getByText("tool allowlist enforced per node")).toBeInTheDocument();
  });

  test("shows the runtime's message when the proof is not available yet (501)", async () => {
    mockProofFetch(async () =>
      Response.json(
        { error: { message: "Information-flow facts (tool inventory) are not available yet.", type: "not_implemented_error" } },
        { status: 501 },
      ),
    );
    render(<FlowIfcProofDialog flowId="demo-flow" onClose={vi.fn()} />);
    await waitFor(() =>
      expect(
        screen.getByText("Information-flow facts (tool inventory) are not available yet."),
      ).toBeInTheDocument(),
    );
    // no stale/empty proof table is rendered on error
    expect(screen.queryByText("verdict")).not.toBeInTheDocument();
  });

  test("re-fetches on Refresh and closes via onClose", async () => {
    const fetchMock = mockProofFetch(async () => Response.json(PROOF));
    const onClose = vi.fn();
    render(<FlowIfcProofDialog flowId="demo-flow" onClose={onClose} />);
    await waitFor(() => expect(screen.getAllByText("violated").length).toBe(2));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: /close dialog/i }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
