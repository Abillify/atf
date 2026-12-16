// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
	type GraphHit,
	fuseRrf,
	questionGroup,
} from "./graph-retrieval.ts";
import type { SearchHit } from "./retrieval.ts";

function captureHit(reference: string, page: number): SearchHit {
	return {
		reference,
		base_ref: reference.replace(/_chunk_\d+$/, ""),
		evidence: { page_start: page, page_end: page },
	};
}

function graphHit(
	chunkRef: string,
	baseRef: string,
	page: number,
	depth = 1,
): GraphHit {
	return {
		chunkRef,
		baseRef,
		pageStart: page,
		pageEnd: page,
		depth,
		paths: 1,
	};
}

describe("questionGroup", () => {
	test("extracts the group letter from a question id", () => {
		expect(questionGroup("q-g-001")).toBe("g");
		expect(questionGroup("q-c-043")).toBe("c");
		expect(questionGroup("q-x-061")).toBe("x");
		expect(questionGroup("other")).toBe("?");
	});
});

describe("fuseRrf", () => {
	test("a chunk found by both legs moves ahead of either leg alone", () => {
		const capture = [
			captureHit("/doc/a.pdf_chunk_0", 1),
			captureHit("/doc/a.pdf_chunk_1", 2),
		];
		const graph = [graphHit("/doc/b.pdf_chunk_3", "/doc/b.pdf", 6)];
		const fused = fuseRrf(capture, graph);
		// The graph's best chunk ties the capture's best (both rank 1 in their
		// leg) and slots in right behind it, ahead of the capture's second.
		expect(fused.map((h) => h.pageRefs)).toEqual([
			["/doc/a.pdf#page=1"],
			["/doc/b.pdf#page=6"],
			["/doc/a.pdf#page=2"],
		]);

		const shared = fuseRrf(capture, [
			graphHit("/doc/a.pdf_chunk_1", "/doc/a.pdf", 2),
			graphHit("/doc/b.pdf_chunk_3", "/doc/b.pdf", 6),
		]);
		// The shared chunk gets both contributions and outranks the graph-only
		// chunk even though the capture alone ranked it second.
		expect(shared[0]?.pageRefs).toEqual(["/doc/a.pdf#page=2"]);
		expect(shared[1]?.pageRefs).toEqual(["/doc/a.pdf#page=1"]);
		expect(shared[2]?.pageRefs).toEqual(["/doc/b.pdf#page=6"]);
	});

	test("a graph-only chunk enters the fused list and the cut is at ten", () => {
		const capture = Array.from({ length: 10 }, (_, i) =>
			captureHit(`/doc/a.pdf_chunk_${i}`, i + 1),
		);
		const graph = [
			graphHit("/doc/b.pdf_chunk_0", "/doc/b.pdf", 1),
			graphHit("/doc/b.pdf_chunk_1", "/doc/b.pdf", 2),
		];
		const fused = fuseRrf(capture, graph);
		expect(fused).toHaveLength(10);
		const refs = fused.flatMap((h) => h.pageRefs);
		expect(refs).toContain("/doc/b.pdf#page=1");
		expect(refs).toContain("/doc/b.pdf#page=2");
	});

	test("an empty graph leg leaves the capture order untouched", () => {
		const capture = [
			captureHit("/doc/a.pdf_chunk_0", 1),
			captureHit("/doc/a.pdf_chunk_1", 2),
		];
		const fused = fuseRrf(capture, []);
		expect(fused.map((h) => h.pageRefs)).toEqual([
			["/doc/a.pdf#page=1"],
			["/doc/a.pdf#page=2"],
		]);
	});

	test("a capture hit without page evidence takes page refs from the graph", () => {
		const capture: SearchHit[] = [{ reference: "/doc/a.pdf_chunk_4" }];
		const graph = [graphHit("/doc/a.pdf_chunk_4", "/doc/a.pdf", 5)];
		const fused = fuseRrf(capture, graph);
		expect(fused).toHaveLength(1);
		expect(fused[0]?.pageRefs).toEqual(["/doc/a.pdf#page=5"]);
	});
});
