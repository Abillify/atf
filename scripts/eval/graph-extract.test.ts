// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
	entityScope,
	edgeTargetBase,
	type ExtractedEdge,
	parseExtraction,
} from "./graph-extract.ts";

describe("parseExtraction", () => {
	test("accepts a well-formed JSON object", () => {
		const parsed = parseExtraction(
			'{"entities":[{"name":"Eskalationsstufe","kind":"term"}],' +
				'"edges":[{"from":"Abschnitt 10","to":"Eskalationsstufe",' +
				'"type":"references_term"}]}',
		);
		expect(parsed?.entities).toEqual([
			{ name: "Eskalationsstufe", kind: "term" },
		]);
		expect(parsed?.edges).toEqual([
			{
				from: "Abschnitt 10",
				to: "Eskalationsstufe",
				type: "references_term",
			},
		]);
	});

	test("strips a fenced code block before parsing", () => {
		const parsed = parseExtraction(
			'```json\n{"entities":[],"edges":[]}\n```',
		);
		expect(parsed).toEqual({ entities: [], edges: [] });
	});

	test("drops entities and edges with an unknown kind or type", () => {
		const parsed = parseExtraction(
			'{"entities":[{"name":"x","kind":"verb"}],' +
				'"edges":[{"from":"a","to":"b","type":"likes"}]}',
		);
		expect(parsed).toEqual({ entities: [], edges: [] });
	});

	test("keeps to_document only when it is a non-empty string", () => {
		const parsed = parseExtraction(
			'{"entities":[{"name":"A","kind":"section"},{"name":"B","kind":"section"}],' +
				'"edges":[{"from":"A","to":"B","type":"references_section",' +
				'"to_document":"  "},{"from":"B","to":"A","type":"references_section",' +
				'"to_document":"Dok"}]}',
		);
		expect(parsed?.edges).toEqual([
			{ from: "A", to: "B", type: "references_section" },
			{ from: "B", to: "A", type: "references_section", to_document: "Dok" },
		]);
	});

	test("returns undefined for malformed JSON or a missing array", () => {
		expect(parseExtraction("not json")).toBeUndefined();
		expect(parseExtraction('{"entities":[]}')).toBeUndefined();
	});
});

describe("entityScope", () => {
	test("scopes a section to its document and leaves others global", () => {
		expect(entityScope("section", "/doc/a.pdf")).toBe("/doc/a.pdf");
		expect(entityScope("term", "/doc/a.pdf")).toBe("");
		expect(entityScope("role", "/doc/a.pdf")).toBe("");
		expect(entityScope("document", "/doc/a.pdf")).toBe("");
	});
});

describe("edgeTargetBase", () => {
	const kindByName = new Map<string, "term" | "section">([
		["abschnitt 3", "section"],
		["eskalationsstufe", "term"],
	]);
	const titleToBase = new Map([["prozess b", "/doc/b.pdf"]]);

	test("a term edge is global (empty scope)", () => {
		const edge: ExtractedEdge = {
			from: "Abschnitt 3",
			to: "Eskalationsstufe",
			type: "references_term",
		};
		expect(edgeTargetBase(edge, kindByName, "/doc/a.pdf", titleToBase)).toBe("");
	});

	test("a same-document section edge keeps the chunk's document", () => {
		const edge: ExtractedEdge = {
			from: "Abschnitt 3",
			to: "Abschnitt 5",
			type: "references_section",
		};
		kindByName.set("abschnitt 5", "section");
		expect(edgeTargetBase(edge, kindByName, "/doc/a.pdf", titleToBase)).toBe(
			"/doc/a.pdf",
		);
	});

	test("a cross-document section edge resolves the named title", () => {
		const edge: ExtractedEdge = {
			from: "Abschnitt 3",
			to: "Abschnitt 10",
			type: "references_section",
			to_document: "Prozess B",
		};
		kindByName.set("abschnitt 10", "section");
		expect(edgeTargetBase(edge, kindByName, "/doc/a.pdf", titleToBase)).toBe(
			"/doc/b.pdf",
		);
	});

	test("an unknown to_document falls back to the chunk's document", () => {
		kindByName.set("abschnitt 10", "section");
		const edge: ExtractedEdge = {
			from: "Abschnitt 3",
			to: "Abschnitt 10",
			type: "references_section",
			to_document: "Unbekannt",
		};
		expect(edgeTargetBase(edge, kindByName, "/doc/a.pdf", titleToBase)).toBe(
			"/doc/a.pdf",
		);
	});
});
