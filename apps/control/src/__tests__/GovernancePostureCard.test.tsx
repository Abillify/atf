// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the GovernancePostureCard (WS10-T07) — the governance-posture
 * tile on /security: score, failed-check list and per-check doc links.
 */
import { render, screen } from "@testing-library/react";
import { describe, test, expect } from "vitest";
import { GovernancePostureCard } from "../components/GovernancePostureCard";
import { postureCheckDocUrl } from "../lib/posture-doc-links";
import type { PostureReport } from "../types/posture";

function report(over: Partial<PostureReport> = {}): PostureReport {
  return {
    generatedAt: "2026-02-01T12:00:00.000Z",
    operationalProfile: "production",
    preset: null,
    status: "fail",
    score: 62,
    summary: { ok: 1, warn: 1, fail: 1 },
    checks: [
      {
        id: "evidence_key",
        area: "evidence",
        status: "ok",
        message: "Evidence signing key is configured.",
      },
      {
        id: "auth_mode",
        area: "auth",
        status: "fail",
        message: "Authentication is disabled.",
      },
      {
        id: "transport",
        area: "transport",
        status: "warn",
        message: "TLS is not configured.",
      },
    ],
    productionGate: { fatal: [], warnings: [] },
    ...over,
  };
}

describe("postureCheckDocUrl", () => {
  test("derives the anchor from the check id", () => {
    expect(postureCheckDocUrl("evidence_key")).toBe(
      "https://github.com/Abillify/atf/blob/main/docs/CAPABILITIES.md#check-evidence_key",
    );
  });
});

describe("GovernancePostureCard", () => {
  test("renders score, failing checks and doc links", () => {
    render(<GovernancePostureCard report={report()} />);
    expect(screen.getByText("62")).toBeInTheDocument();
    // Failing + warning checks are listed, the ok check is not.
    expect(screen.getByText("auth_mode")).toBeInTheDocument();
    expect(screen.getByText("transport")).toBeInTheDocument();
    expect(screen.queryByText("evidence_key")).not.toBeInTheDocument();
    expect(
      screen.getByText("Authentication is disabled."),
    ).toBeInTheDocument();
    const links = screen.getAllByRole("link", { name: /Docs: / });
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute(
      "href",
      "https://github.com/Abillify/atf/blob/main/docs/CAPABILITIES.md#check-auth_mode",
    );
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");
  });

  test("all-passing report shows no check list", () => {
    render(
      <GovernancePostureCard
        report={
          report({
            status: "ok",
            score: 100,
            summary: { ok: 1, warn: 0, fail: 0 },
            checks: [
              {
                id: "evidence_key",
                area: "evidence",
                status: "ok",
                message: "Evidence signing key is configured.",
              },
            ],
          })
        }
      />,
    );
    expect(screen.getByText("100")).toBeInTheDocument();
    expect(
      screen.getByText("All governance checks pass — nothing to fix right now."),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: /Docs: / }),
    ).not.toBeInTheDocument();
  });

  test("loading state before the first report", () => {
    render(<GovernancePostureCard report={null} isLoading />);
    expect(
      screen.getByText("Loading governance posture…"),
    ).toBeInTheDocument();
  });

  test("error without a report is surfaced", () => {
    render(
      <GovernancePostureCard report={null} isLoading={false} error="HTTP 503" />,
    );
    expect(screen.getByText("HTTP 503")).toBeInTheDocument();
    expect(
      screen.getByText("The runtime has not reported a posture yet."),
    ).toBeInTheDocument();
  });
});
