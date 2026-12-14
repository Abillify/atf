// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
	buildMultiHopSet,
	glossaryPageForTerm,
	matrixPageForTopic,
	processPageForSection,
} from "./build-multi-hop.ts";
import { pageRef } from "../golden-set.ts";

const built = buildMultiHopSet();
const { set, documents } = built;

const docById = new Map(set.documents.map((d) => [d.id, d]));
const docByPage = new Map(
	documents.map((d) => [
		d.id,
		new Map(d.content.map((p) => [p.page, p])),
	]),
);

/** Plain text of a corpus page (paragraphs only; tables rendered as cells). */
function pageText(docId: string, page: number): string {
	const corpusDoc = docByPage.get(docId);
	const corpusPage = corpusDoc?.get(page);
	if (corpusPage === undefined) return "";
	const parts: string[] = [];
	for (const block of corpusPage.blocks) {
		if (block.type === "paragraph") parts.push(block.text);
		else if (block.type === "table") {
			for (const row of block.rows) parts.push(row.join(" "));
		}
	}
	return parts.join("\n");
}

describe("buildMultiHopSet", () => {
	test("is deterministic across builds", () => {
		const again = buildMultiHopSet();
		expect(again.set).toEqual(set);
		expect(again.documents).toEqual(documents);
	});

	test("passes the shared golden-set validation", () => {
		// buildMultiHopSet() runs parseGoldenSet internally; reaching here at
		// all means every cross-document id, page bound and abstain rule holds.
		expect(set.documents.length).toBe(8);
		expect(set.questions.length).toBeGreaterThan(50);
	});

	test("covers the three hop shapes plus abstentions", () => {
		const byPrefix = (prefix: string) =>
			set.questions.filter((q) => q.id.startsWith(`q-${prefix}-`));
		// 2-hop via the glossary (sections 1/4/7/10 of each of six processes),
		// 2-hop via the matrix, 3-hop chain, plus the abstention group.
		expect(byPrefix("g").length).toBe(24);
		expect(byPrefix("m").length).toBe(18);
		expect(byPrefix("c").length).toBe(18);
		expect(byPrefix("x").length).toBe(6);
	});

	test("every answerable question expects at least two documents", () => {
		for (const q of set.questions) {
			if (q.abstain === true) {
				expect(q.crossDocuments).toBeUndefined();
				continue;
			}
			expect(q.crossDocuments?.length ?? 0).toBeGreaterThanOrEqual(1);
			const docs = new Set([
				q.document,
				...(q.crossDocuments ?? []).map((c) => c.document),
			]);
			expect(docs.size).toBeGreaterThanOrEqual(2);
		}
	});

	test("cross-document expectations stay inside their document", () => {
		for (const q of set.questions) {
			for (const cross of q.crossDocuments ?? []) {
				const doc = docById.get(cross.document);
				expect(doc).toBeDefined();
				for (const page of cross.pages ?? []) {
					expect(page).toBeLessThanOrEqual(doc?.pages ?? 0);
				}
			}
		}
	});

	test("the primary page carries the question text verbatim", () => {
		for (const q of set.questions) {
			if (q.abstain === true) continue;
			const page = q.expectedPages[0];
			expect(page).toBeDefined();
			const text = pageText(q.document, page ?? 1);
			expect(text.includes(q.question)).toBe(true);
		}
	});

	test("cross-hop pages never carry the question text", () => {
		for (const q of set.questions) {
			for (const cross of q.crossDocuments ?? []) {
				for (const page of cross.pages ?? []) {
					expect(pageText(cross.document, page).includes(q.question)).toBe(
						false,
					);
				}
			}
		}
	});

	test("3-hop questions name no term on their glossary page", () => {
		// The chain's last hop must be reachable only by following the chain:
		// the question text must not contain the term defined on the expected
		// glossary page.
		const termOnGlossaryPage = new Map<number, string>();
		for (let termIndex = 0; termIndex < 16; termIndex++) {
			const text = pageText("begriffsliste", glossaryPageForTerm(termIndex));
			const match = /Begriff "([^"]+)"/.exec(text);
			if (match?.[1] !== undefined) {
				termOnGlossaryPage.set(glossaryPageForTerm(termIndex), match[1]);
			}
		}
		expect(termOnGlossaryPage.size).toBe(16);
		const chains = set.questions.filter((q) =>
			q.id.startsWith("q-c-"),
		);
		expect(chains.length).toBeGreaterThan(0);
		for (const q of chains) {
			const glossary = (q.crossDocuments ?? []).find(
				(c) => c.document === "begriffsliste",
			);
			expect(glossary?.pages?.length).toBe(1);
			const term = termOnGlossaryPage.get(glossary?.pages?.[0] ?? -1);
			expect(term).toBeDefined();
			expect(q.question.includes(term ?? "")).toBe(false);
		}
	});

	test("the intermediate hop of a chain really points on to the glossary", () => {
		for (const q of set.questions.filter((c) => c.id.startsWith("q-c-"))) {
			const [middle] = (q.crossDocuments ?? []).filter(
				(c) => c.document !== "begriffsliste",
			);
			expect(middle).toBeDefined();
			const text = pageText(middle?.document ?? "", middle?.pages?.[0] ?? -1);
			expect(text).toContain("Begriffsliste");
			expect(text).toContain("siehe dort");
		}
	});

	test("the matrix hop names the responsible role on its page", () => {
		for (const q of set.questions.filter((m) => m.id.startsWith("q-m-"))) {
			const matrix = (q.crossDocuments ?? []).find(
				(c) => c.document === "zustaendigkeitsmatrix",
			);
			expect(matrix?.pages?.length).toBe(1);
			const text = pageText("zustaendigkeitsmatrix", matrix?.pages?.[0] ?? -1);
			expect(text).toContain("Zustaendigkeit");
			expect(text).toContain("Rolle");
		}
	});

	test("page helpers agree with the fixture documents", () => {
		expect(docById.get("begriffsliste")?.pages).toBe(
			glossaryPageForTerm(15),
		);
		expect(docById.get("zustaendigkeitsmatrix")?.pages).toBe(
			matrixPageForTopic(7),
		);
		expect(docById.get("prozess-antrag")?.pages).toBe(
			processPageForSection(10),
		);
	});

	test("expected references resolve through the harness reference scheme", () => {
		const q = set.questions.find((question) => question.id.startsWith("q-g-"));
		expect(q).toBeDefined();
		const doc = docById.get(q?.document ?? "");
		const cross = q?.crossDocuments?.[0];
		const crossDoc = docById.get(cross?.document ?? "");
		// The harness derives `<base_ref>#page=<n>` per document; the fixture
		// pages must map onto distinct references across the chain.
		const refs = new Set([
			pageRef(doc?.reference ?? "", q?.expectedPages[0] ?? -1),
			pageRef(crossDoc?.reference ?? "", cross?.pages?.[0] ?? -1),
		]);
		expect(refs.size).toBe(2);
	});

	test("abstain questions ask for terms the corpus does not define", () => {
		const glossaryText = documents
			.find((d) => d.id === "begriffsliste")
			?.content.map((p) => pageText("begriffsliste", p.page))
			.join("\n");
		for (const q of set.questions.filter((question) => question.abstain === true)) {
			const name = /Begriff "([^"]+)"/.exec(q.question)?.[1];
			expect(name).toBeDefined();
			expect(glossaryText?.includes(name ?? "")).toBe(false);
		}
	});
});
