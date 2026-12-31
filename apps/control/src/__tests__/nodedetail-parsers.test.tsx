// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Node detail parsers (request sections, LLM messages, retrieval findings,
 * JSON helpers) and the request node's copyable variables table.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	isJsonString,
	parseLlmMessages,
	parseRequestSections,
	parseRetrievalResponse,
	stripCodeFence,
} from "../components/graph/nodedetail/parsers";
import { VariablesTable } from "../components/graph/nodedetail/VariablesTable";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("parseRequestSections", () => {
	test("splits on box-drawing headers and keeps a preamble", () => {
		const text = [
			"leading note",
			"═══ USER MESSAGE ═══",
			'payload {"a":"==="}',
			"  ═══ RESOLVED VARIABLES ═══  ",
			"x = 1",
			"═══ EMPTY ═══",
		].join("\n");
		expect(parseRequestSections(text)).toEqual({
			Preamble: "leading note",
			"USER MESSAGE": 'payload {"a":"==="}',
			"RESOLVED VARIABLES": "x = 1",
			EMPTY: "",
		});
	});

	test("ASCII equals signs are no header", () => {
		expect(parseRequestSections("=== NOT A HEADER ===\nbody")).toEqual({
			Preamble: "=== NOT A HEADER ===\nbody",
		});
	});
});

describe("parseLlmMessages", () => {
	test("splits role-prefixed lines, content may span lines", () => {
		expect(
			parseLlmMessages(
				"system: be brief\nUser: hi\nsecond line\nassistant:hello",
			),
		).toEqual([
			{ role: "system", content: "be brief" },
			{ role: "user", content: "hi\nsecond line" },
			{ role: "assistant", content: "hello" },
		]);
	});

	test("a role word mid-text is no message list", () => {
		expect(parseLlmMessages("Please answer.\nUser: hi")).toBeNull();
	});

	test("falls back to --- role --- and [ROLE] delimiters", () => {
		expect(parseLlmMessages("--- system ---\nrules\n[USER]\nquestion")).toEqual(
			[
				{ role: "system", content: "rules" },
				{ role: "user", content: "question" },
			],
		);
		expect(parseLlmMessages("[USER]\nonly one")).toBeNull();
	});
});

describe("parseRetrievalResponse", () => {
	test("reads a findings array", () => {
		expect(
			parseRetrievalResponse(
				JSON.stringify([
					{ id: "c-1", title: "handbook.pdf", score: 0.9 },
					{ id: "c-2", retrievalScore: 0.4, metadata: { title: "faq.md" } },
				]),
			),
		).toEqual({
			findings: [
				{ id: "c-1", title: "handbook.pdf", score: 0.9 },
				{ id: "c-2", title: "faq.md", score: 0.4 },
			],
			totalMatches: 2,
		});
	});

	test("rejects arrays that are no findings", () => {
		expect(
			parseRetrievalResponse(JSON.stringify([{ type: "text", text: "x" }])),
		).toBeNull();
		expect(parseRetrievalResponse("[]")).toBeNull();
	});

	test("reads the normalised and the tool-result object shapes", () => {
		expect(
			parseRetrievalResponse(
				JSON.stringify({ totalMatches: 7, findings: [{ id: "a" }] }),
			),
		).toEqual({
			findings: [{ id: "a", title: undefined, score: undefined }],
			totalMatches: 7,
		});
		expect(
			parseRetrievalResponse(
				JSON.stringify({ findings: [{ id: "a" }, { id: "b" }] }),
			)?.totalMatches,
		).toBe(2);
		expect(
			parseRetrievalResponse(
				JSON.stringify({ retrieved: 3, chunks: [{ id: "a" }] }),
			)?.totalMatches,
		).toBe(3);
		expect(
			parseRetrievalResponse(JSON.stringify({ chunks: [{ id: "a" }] }))
				?.totalMatches,
		).toBe(1);
	});

	test("other JSON and non-JSON give null", () => {
		expect(parseRetrievalResponse(JSON.stringify({ answer: "x" }))).toBeNull();
		expect(parseRetrievalResponse("not json")).toBeNull();
		expect(parseRetrievalResponse("42")).toBeNull();
	});
});

describe("JSON helpers", () => {
	test("isJsonString checks the outer brackets", () => {
		expect(isJsonString(' {"a":1} ')).toBe(true);
		expect(isJsonString("[1]")).toBe(true);
		expect(isJsonString("plain")).toBe(false);
	});

	test("stripCodeFence removes one surrounding fence", () => {
		expect(stripCodeFence('```json\n{"a":1}\n```')).toBe('{"a":1}');
		expect(stripCodeFence("```\nx```")).toBe("x");
		expect(stripCodeFence("  no fence ")).toBe("no fence");
	});
});

const VARIABLES = [
	"Identity & routing attributes (context.*):",
	"  userName = Alex   ← jwt.name",
	"  tenant = (not set)",
	"(none)",
	"Request params (params.*):",
	"  language = en   ← body",
	"OAuth scopes:",
	"  granted = flows:read   ← token",
	"JWT claim values (claims.*):",
	"  sub = user-a",
	"JWT claim names:",
	"  sub, email, roles",
].join("\n");

describe("VariablesTable", () => {
	test("renders each subsection as copyable references", () => {
		render(<VariablesTable text={VARIABLES} />);
		expect(
			screen.getByRole("button", { name: /context\.userName/ }),
		).toBeInTheDocument();
		expect(screen.getByText("Alex")).toBeInTheDocument();
		expect(screen.getByText("← jwt.name")).toBeInTheDocument();
		expect(screen.getByText("(not set)")).toHaveClass("italic");
		expect(
			screen.getByRole("button", { name: /params\.language/ }),
		).toBeInTheDocument();
		expect(screen.getByText("granted")).toBeInTheDocument();
		expect(screen.getByText("flows:read")).toBeInTheDocument();
		// claims.sub is both a decoded value and a claim name.
		expect(
			screen.getAllByRole("button", { name: /claims\.sub$/ }),
		).toHaveLength(2);
		expect(
			screen.getByRole("button", { name: /claims\.roles/ }),
		).toBeInTheDocument();
	});

	test("a click copies the reference and confirms briefly", async () => {
		vi.useFakeTimers();
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});
		render(<VariablesTable text={VARIABLES} />);
		const chip = screen.getByRole("button", { name: /context\.userName/ });
		await act(async () => {
			fireEvent.click(chip);
		});
		expect(writeText).toHaveBeenCalledWith("context.userName");
		expect(chip).toHaveTextContent("✓");
		act(() => vi.advanceTimersByTime(1300));
		expect(chip).not.toHaveTextContent("✓");
	});

	test("a claim-names line without claims and unparsable text fall back to the raw text", () => {
		const { container } = render(
			<VariablesTable text={"JWT claim names:\n  (no decodable JWT claims)"} />,
		);
		expect(container.querySelector("pre")).toHaveTextContent(
			"no decodable JWT claims",
		);
	});
});
