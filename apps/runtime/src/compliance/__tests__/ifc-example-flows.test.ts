// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Every shipped example flow under `deploy/examples/flows/` (and the cookbook,
 * which CI validates as its own flows directory) through the static
 * information-flow analysis (WS23-T11, ADR 0077).
 *
 * The point of this test is the recorded expectation, not a green sweep: the
 * violations that appear under a bare deployment are listed here with the
 * reason each one exists, and the deployment inputs that release them are
 * named. They are NOT filtered away — if an example starts violating
 * differently (or a clean one starts violating at all), this test fails and
 * the expectation has to be re-read and re-justified.
 *
 * Two deployment scenarios are checked, both taken from files in this repo:
 *
 *  1. BARE — no tool inventory, no approval list, no PII vault. This is what
 *     `flows prove-flow` computes when the deployment env is empty, and it is
 *     the fail-safe reading of each flow file alone.
 *  2. EXAMPLE STACK — the inputs `deploy/examples/compose.yaml` actually sets:
 *     `APPROVAL_REQUIRE_TOOLS=gate/ticket_create` and `PII_VAULT_ENABLED=true`,
 *     plus the annotation ATF Search serves for `retrieve_evidence`
 *     (`SEARCH_TOOL_ANNOTATIONS` in `apps/search/src/handlers/mcp.ts`).
 *
 * Expected violations under BARE (exactly these, no others):
 *
 *  - `tool-use-with-approval` — `assist`→`gate/ticket_lookup` and
 *    `file-ticket`→`gate/ticket_create` with `personal`. The flow's own file
 *    declares no gate; the write-tool gate lives in the deployment
 *    (`APPROVAL_REQUIRE_TOOLS` in `compose.yaml`, as the flow's description
 *    says). Released by the stack's approval list (write tool) and by the
 *    stack's PII vault (read tool, personal-only).
 *  - `support-assistant` — `act`→`gate/ticket_create` with `personal`. Same
 *    pattern: gating is deployment configuration here, released by the
 *    stack's approval list.
 *  - `cb-approval-write-tool` — `look_up`→`gate/ticket_lookup` with
 *    `personal`. The write tool IS gated in the flow file itself
 *    (`config.requiresApproval`), so it stays declassified in both scenarios;
 *    the READ tool is never gated anywhere, and only the stack's PII vault
 *    (tokenization before the model/tool sees the value) releases it.
 *    `file_ticket`→`vectorsearch/retrieve_evidence` is the evidence lookup of
 *    `config.toolContext`: the runtime sends the ticket arguments to it without
 *    asking anybody, so neither an approval nor the vault releases it. It is
 *    fine only because ATF Search declares the tool read-only.
 *
 * Under the EXAMPLE STACK all example flows hold — which is the shipped
 * promise: the examples are compliant with the stack that ships next to them.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

import { setProviderRegistry } from "../../config/providers.js";
import {
  isExampleFile,
  isReservedFlowBase,
  resolveFlowFile,
} from "../../graph/flow-parser/loader.js";
import { clearTemplateRegistryCache } from "../../graph/flow-parser/template-registry.js";
import { isTemplateFileName } from "../../graph/flow-parser/template.js";
import { computeFlowDigest } from "../../graph/flow-revision.js";
import type { IfcProof, IfcToolInfo } from "../ifc/analyze.js";
import { proveFlow } from "../ifc/prove-flow.js";
import { isFlowFileExtension } from "../../util/parse-flow-file.js";

const EXAMPLES_DIR = path.join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "deploy",
  "examples",
  "flows",
);
const COOKBOOK_DIR = path.join(EXAMPLES_DIR, "cookbook");

/** Same synthetic provider instance CI and `deploy/examples/compose.yaml` use. */
beforeEach(() => {
  clearTemplateRegistryCache();
  setProviderRegistry([
    {
      name: "quickstart",
      protocol: "openai",
      url: "http://model-mock:8080/v1",
      local: true,
    },
  ]);
});

afterEach(() => {
  setProviderRegistry(undefined);
  clearTemplateRegistryCache();
});

/** The live-flow files of one flows directory — exactly what the loader scans. */
function flowFiles(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((file) => {
      const ext = path.extname(file).toLowerCase();
      if (!isFlowFileExtension(ext)) return false;
      const base = path.basename(file, ext);
      return (
        !isReservedFlowBase(base) &&
        !isExampleFile(base) &&
        !isTemplateFileName(file)
      );
    })
    .sort();
}

interface Deployment {
  /** `APPROVAL_REQUIRE_TOOLS` of the deployment. */
  globalApprovalPatterns: readonly string[];
  /** `PII_VAULT_ENABLED` of the deployment. */
  piiVaultEnabled: boolean;
  /** The vault covers tool results and fails closed (not the defaults). */
  piiVaultStrict?: boolean;
  /** Tools of the live inventory; a tool not listed counts as egress. */
  tools?: readonly IfcToolInfo[];
}

const BARE: Deployment = { globalApprovalPatterns: [], piiVaultEnabled: false };
/** What `deploy/examples/compose.yaml` sets for the Runtime. */
const EXAMPLE_STACK: Deployment = {
  globalApprovalPatterns: ["gate/ticket_create"],
  piiVaultEnabled: true,
  tools: [
    {
      id: "vectorsearch/retrieve_evidence",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
  ],
};

function proveDir(dir: string, deployment: Deployment): Map<string, IfcProof> {
  const proofs = new Map<string, IfcProof>();
  for (const file of flowFiles(dir)) {
    const flow = resolveFlowFile(path.join(dir, file));
    proofs.set(
      flow.id,
      proveFlow({
        flow,
        flowDigest: computeFlowDigest(flow),
        // Without an inventory every tool counts as egress (fail safe), which
        // is also what the CLI does without --tools.
        tools: deployment.tools ?? [],
        globalApprovalPatterns: deployment.globalApprovalPatterns,
        piiVault: {
          enabled: deployment.piiVaultEnabled,
          detokenizeTools: [],
          ...(deployment.piiVaultStrict === true
            ? { scope: "messages+context" as const, failMode: "closed" as const }
            : {}),
        },
        createdAt: "2026-12-18T00:00:00.000Z",
      }),
    );
  }
  return proofs;
}

function mustProof(proofs: Map<string, IfcProof>, id: string): IfcProof {
  const proof = proofs.get(id);
  if (proof === undefined) throw new Error(`no proof for flow ${id}`);
  return proof;
}

/** `"<nodeId>-><sinkRef>"` for every violated sink entry, sorted. */
function violatedSinks(proof: IfcProof): string[] {
  return proof.sinks
    .filter((s) => s.status === "violated")
    .map((s) => `${s.nodeId}->${s.sink.ref}`)
    .sort();
}

function violatedIds(proofs: Map<string, IfcProof>): string[] {
  return [...proofs.entries()]
    .filter(([, proof]) => proof.verdict === "violated")
    .map(([id]) => id)
    .sort();
}

describe("example flows through the IFC analysis (deploy/examples/flows)", () => {
  test("the walk sees the shipped flow files, not an empty set", () => {
    const top = flowFiles(EXAMPLES_DIR);
    const cookbook = flowFiles(COOKBOOK_DIR);
    // Spot-check both directories and the reserved/example/template skips.
    expect(top).toContain("04-tool-use-with-approval.yaml");
    expect(top).toContain("quickstart.yaml");
    expect(top).not.toContain("compliance-policy.example.yaml");
    expect(top).not.toContain("mcp.yaml");
    expect(cookbook).toContain("09-approval-write-tool.yaml");
    expect(cookbook).toContain("15-handbook-template.yaml"); // a flow that extends a template
    expect(cookbook).not.toContain("constants.example.yaml");
    expect(cookbook).not.toContain("model-shortcuts.yaml");
  });

  test("bare deployment: exactly the three deployment-gated flows violate", () => {
    const proofs = new Map([
      ...proveDir(EXAMPLES_DIR, BARE),
      ...proveDir(COOKBOOK_DIR, BARE),
    ]);
    expect(violatedIds(proofs)).toEqual([
      "cb-approval-write-tool",
      "support-assistant",
      "tool-use-with-approval",
    ]);
    // Exact sink sets — a changed shape here must be re-justified, not adapted.
    expect(violatedSinks(mustProof(proofs, "tool-use-with-approval"))).toEqual([
      "assist->gate/ticket_lookup",
      "file-ticket->gate/ticket_create",
    ]);
    expect(violatedSinks(mustProof(proofs, "support-assistant"))).toEqual([
      "act->gate/ticket_create",
    ]);
    expect(violatedSinks(mustProof(proofs, "cb-approval-write-tool"))).toEqual([
      "file_ticket->vectorsearch/retrieve_evidence",
      "look_up->gate/ticket_lookup",
    ]);
    // Every violation carries personal data and a witness path (ADR 0077 §6).
    for (const id of violatedIds(proofs)) {
      for (const sink of mustProof(proofs, id).sinks.filter(
        (s) => s.status === "violated",
      )) {
        expect(sink.reachingClasses).toEqual(["personal"]);
        expect((sink.witness ?? []).length).toBeGreaterThan(0);
      }
    }
  });

  test("example stack as shipped: the vault defaults release no tool", () => {
    // compose.yaml leaves PII_VAULT_SCOPE and PII_DETECTOR_FAIL_MODE at their
    // defaults, so tool results and a failed detector can carry plaintext.
    const proofs = new Map([
      ...proveDir(EXAMPLES_DIR, EXAMPLE_STACK),
      ...proveDir(COOKBOOK_DIR, EXAMPLE_STACK),
    ]);
    expect(violatedIds(proofs)).toEqual([
      "cb-approval-write-tool",
      "tool-use-with-approval",
    ]);
  });

  test("example stack with a strict vault: every example flow holds", () => {
    const strict = { ...EXAMPLE_STACK, piiVaultStrict: true };
    const proofs = new Map([
      ...proveDir(EXAMPLES_DIR, strict),
      ...proveDir(COOKBOOK_DIR, strict),
    ]);
    expect(violatedIds(proofs)).toEqual([]);
    // The releases are the ones the stack provides, named in the proof:
    // the write tool via the approval list, the read tool via the PII vault.
    // `settle-payment` releases through the flow file's own
    // `config.requiresApproval` rule (10-payment-quorum.yaml), not the env.
    const approvalRefs = [...proofs.values()]
      .flatMap((p) => p.sinks)
      .filter((s) => s.declassifiedBy?.kind === "approval")
      .map((s) => `${s.nodeId}->${s.sink.ref}`);
    expect(approvalRefs.sort()).toEqual([
      "act->gate/ticket_create",
      "file-ticket->gate/ticket_create",
      "file_ticket->gate/ticket_create",
      "settle-payment->gate/payment_settle",
    ]);
    const vaultRefs = [...proofs.values()]
      .flatMap((p) => p.sinks)
      .filter((s) => s.declassifiedBy?.kind === "pii-vault")
      .map((s) => `${s.nodeId}->${s.sink.ref}`);
    expect(vaultRefs.sort()).toEqual([
      "assist->gate/ticket_lookup",
      "look_up->gate/ticket_lookup",
    ]);
  });

  test("approval list without the vault: the read tool stays violated", () => {
    // Isolates which control releases which sink: compose's APPROVAL_REQUIRE_TOOLS
    // alone declassifies the write tool, but the ungated read tool keeps
    // personal data flowing until the vault (PII_VAULT_ENABLED) is on too.
    const proofs = new Map([
      ...proveDir(EXAMPLES_DIR, { ...BARE, globalApprovalPatterns: ["gate/ticket_create"] }),
      ...proveDir(COOKBOOK_DIR, { ...BARE, globalApprovalPatterns: ["gate/ticket_create"] }),
    ]);
    expect(violatedIds(proofs)).toEqual([
      "cb-approval-write-tool",
      "tool-use-with-approval",
    ]);
    expect(violatedSinks(mustProof(proofs, "tool-use-with-approval"))).toEqual([
      "assist->gate/ticket_lookup",
    ]);
    expect(violatedSinks(mustProof(proofs, "cb-approval-write-tool"))).toEqual([
      "file_ticket->vectorsearch/retrieve_evidence",
      "look_up->gate/ticket_lookup",
    ]);
  });
});
