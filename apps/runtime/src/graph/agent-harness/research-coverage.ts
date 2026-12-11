// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * What a coverage-queue research did with every document it was given. The
 * Runtime observed it: `full_text` means it saw gap-free reads of the whole
 * document, not that a model says so.
 */

import { isCoverageTerminal, isDocumentFullyCovered } from "./coverage-evidence.js";
import type { CoverageDocument, CoverageLedger, CoverageQueueConfig } from "./coverage-types.js";
import type { StopReason } from "./types.js";

export interface ResearchDocument {
	ref: string;
	/** `open`: the research ended before it decided about this one. */
	outcome: "used" | "excluded" | "open";
	/** What the decision rests on. */
	basis: "full_text" | "summary" | "score" | "none";
	reason?: string;
	/** Version of the document that was read. */
	modified?: string;
}

export interface ResearchCoverage {
	source_tool: string;
	/** Documents the source says there are. */
	listed: number;
	used: number;
	excluded: number;
	/** Listed but not decided about, or not even named by the source. */
	open: number;
	/** Every document decided about, every required search made, and the reviewer, if there is one, agreed. */
	complete: boolean;
	stop_reason: StopReason;
	/** Absent for tenants without content logging. */
	documents?: ResearchDocument[];
}

function describe(document: CoverageDocument, overflow: ReadonlySet<string>): ResearchDocument {
	const settled = !overflow.has(document.ref);
	const outcome =
		settled && document.status === "reviewed"
			? "used"
			: settled && document.status === "excluded"
				? "excluded"
				: "open";
	const basis = isDocumentFullyCovered(document)
		? "full_text"
		: outcome === "open"
			? "none"
			: document.triageSource === "rerank"
				? "score"
				: "summary";
	return {
		ref: document.ref,
		outcome,
		basis,
		...(document.reason !== undefined ? { reason: document.reason } : {}),
		...(document.modified !== undefined ? { modified: document.modified } : {}),
	};
}

export function researchCoverage(
	ledger: CoverageLedger,
	config: CoverageQueueConfig | undefined,
	end: { reason: StopReason; verified: boolean | undefined },
): ResearchCoverage {
	const overflow = new Set(ledger.overflowRefs);
	const documents = ledger.documents.map((d) => describe(d, overflow));
	const count = (outcome: ResearchDocument["outcome"]) =>
		documents.filter((d) => d.outcome === outcome).length;
	const used = count("used");
	const excluded = count("excluded");
	const listed = Math.max(ledger.total, documents.length);
	const open = listed - used - excluded;
	return {
		source_tool: ledger.sourceTool,
		listed,
		used,
		excluded,
		open,
		complete:
			open === 0 &&
			end.reason === "completed" &&
			end.verified !== false &&
			isCoverageTerminal(ledger, config),
		stop_reason: end.reason,
		documents,
	};
}
