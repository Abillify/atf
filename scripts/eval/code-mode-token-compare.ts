// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Code-mode token comparison (task T5.3, ADR-0048).
 *
 * The same research task — six documents to read before answering — run two
 * ways, and the model-visible context of every model turn is measured:
 *
 *   - `direct`: the classic agent loop. One tool call per turn, the way a
 *     small local model actually behaves; every tool result enters the
 *     conversation window and is re-sent on every following turn.
 *   - `code-mode`: one `run_tool_program` call. The program runs in the
 *     sandbox and makes the six tool calls over the RPC bridge; intermediate
 *     results never enter the model window, only the emitted digest does.
 *
 * The code-mode side is NOT a simulation: the real bridge
 * (`apps/runtime/src/graph/code-mode.ts`) runs the real generated program as
 * a real child process and answers its calls through a mock MCP server, so
 * the digest the second turn sees is the actual tool result the bridge
 * produces. The direct side is a model of the loop's message payloads — the
 * same payloads the trace records as prompt tokens — because running a real
 * model here would measure the model, not the structure.
 *
 * Token counts use the runtime's own fallback estimator (`estimateTokensFrom
 * Text`, ~4 chars/token), the same one budget enforcement uses when a
 * provider reports no usage. Absolute numbers are therefore approximate; the
 * RATIO is structural and does not depend on the estimator's accuracy.
 *
 * Deterministic by construction: fixed texts, no clock, no randomness. The
 * output is a measurement note for docs/FLOW-COOKBOOK.md — deliberately NOT
 * a published benchmark (docs/BENCHMARKS.md rules do not apply to it, and it
 * must not be referenced from there).
 *
 * With `--wasm` the program runs in the real Wasm backend (ADR 0064) instead
 * of a child process: the same bridge, the same generated program, the same
 * protocol — only the execution machinery differs. The token numbers are
 * identical either way (the model never sees the sandbox), so the flag exists
 * to prove the Wasm path carries the real workload, not to change the ratio.
 *
 * Usage:
 *   bun run scripts/eval/code-mode-token-compare.ts [--json <path>] [--wasm]
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCodeModeTools } from "../../apps/runtime/src/graph/code-mode.ts";
import { estimateTokensFromText } from "../../apps/runtime/src/observability/cost.ts";
import { WasmSandboxBackend } from "../../apps/runtime/src/sandbox/wasm-backend.ts";
import { DEFAULT_SANDBOX_LIMITS } from "../../apps/runtime/src/sandbox/policy.ts";
import type { ExecRuntime } from "../../apps/runtime/src/graph/exec-runtime.ts";
import type { FlowNode } from "../../apps/runtime/src/types/flow.ts";
import type { McpWrapperService } from "../../apps/runtime/src/mcp/mcp-wrapper.ts";
import type {
	SandboxProgramOutcome,
	SandboxService,
} from "../../apps/runtime/src/sandbox/sandbox-service.ts";
import type {
	SandboxRpcHandle,
	SandboxRunResult,
} from "../../apps/runtime/src/sandbox/docker-backend.ts";

// ── the scenario ───────────────────────────────────────────────────────────

/** The tool the research needs, and the collection it reads. */
const TOOL_REF = "search/search_documents";
const COLLECTION = "cases";

/** Six queries, one per document the answer needs. Fixed, not generated. */
const QUERIES = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"] as const;

/**
 * One retrieved document: a fixed ~3,000-character passage. Realistic length
 * for a chunk a retrieval tool returns; the exact wording only matters in
 * that it is stable across runs.
 */
function documentText(marker: string): string {
	const sentence =
		`The ${marker} case file records the intake date, the assigned handler, ` +
		`the three status changes since opening, and the note that the counterparty ` +
		`responded twice in writing; each entry carries its own timestamp and the ` +
		`archive reference under which the original scan is filed. `;
	return sentence.repeat(12);
}

/** The tool result a direct call returns: the full passage. */
function toolResultFor(query: string): unknown {
	return {
		documents: [
			{
				id: `doc-${query}`,
				collection: COLLECTION,
				score: 0.91,
				text: documentText(query),
			},
		],
	};
}

const SYSTEM_PROMPT =
	"Research the case the user describes and report the findings as bullet " +
	"points with the document each finding came from. Stop as soon as the " +
	"question is answered; do not keep searching for confirmation.";

const USER_QUERY =
	"What is the current status of the six cases alpha, bravo, charlie, delta, " +
	"echo and foxtrot, and which of them changed status this week?";

/** The final answer — identical in both modes, so only the context differs. */
const FINAL_ANSWER = QUERIES.map(
	(q) => `- ${q}: status recorded in doc-${q}, changed this week.`,
).join("\n");

/**
 * The program a model would author for code mode. Fixed here so the
 * measurement is reproducible; it is the shape the tool description asks
 * for: loop over the queries, keep only what the answer needs, emit one
 * digest.
 */
const PROGRAM_SOURCE = `
const queries = ${JSON.stringify([...QUERIES])};
const findings = [];
for (const q of queries) {
  const hits = await search_search_documents({
    query: q,
    collection: ${JSON.stringify(COLLECTION)},
    limit: 1,
  });
  for (const doc of hits.documents ?? []) {
    findings.push({ id: doc.id, summary: String(doc.text).slice(0, 160) });
  }
}
emit({ documents: findings.length, findings });
`;

// ── the code-mode run (real bridge, real child process) ────────────────────

interface CodeModeRun {
	/** The tool result the model would see — the bridge's real return value. */
	toolResult: Record<string, unknown>;
	/** Tool refs the mock MCP server was actually called with. */
	bridgedCalls: string[];
	/** The tool description the model sees (it is part of every prompt). */
	toolDescription: string;
}

/**
 * Run the program through the real bridge: the generated script executes as
 * a child process (the same `node`/`bun` running this script), its RPC calls
 * are answered from the fixed corpus, and the emitted digest comes back
 * exactly as a deployment would return it. The mock sandbox stands in for
 * the container runtime only; the bridge, the generated program and the
 * protocol are the production ones.
 */
export interface RunCodeModeOptions {
	/** Run the program in the Wasm backend instead of a child process. */
	wasm?: boolean;
}

export async function runCodeMode(opts: RunCodeModeOptions = {}): Promise<CodeModeRun> {
	const dir = await mkdtemp(join(tmpdir(), "atf-t53-"));
	const scriptFile = join(dir, "program.mjs");
	const bridgedCalls: string[] = [];
	const wasmBackend = opts.wasm === true ? new WasmSandboxBackend() : undefined;

	const mcpWrapper = {
		listTools: async () => [TOOL_REF],
		getFilteredToolSchema: async (_server: string, tool: string) => ({
			name: tool,
			inputSchema: { type: "object", properties: {} },
		}),
		callTool: async (
			_server: string,
			tool: string,
			args: Record<string, unknown>,
		) => {
			bridgedCalls.push(tool);
			return { content: toolResultFor(String(args.query ?? "")) };
		},
	} as unknown as McpWrapperService;

	const runtime = {
		mcpWrapper,
		ctx: { executionId: "t53-compare" },
		metrics: { recordCounter: () => {} },
		onToolCall: async () => {},
		onToolResult: async () => {},
		onNodeDiagnostic: () => {},
	} as unknown as ExecRuntime;

	const node: FlowNode = {
		id: "research",
		type: "llm",
		tools: [TOOL_REF],
		config: { codeMode: { enabled: true, tools: [TOOL_REF] } },
	};

	const sandbox = {
		available: true,
		writeScript: async (params: { relativePath: string; content: string }) => {
			await Bun.file(scriptFile).write(params.content);
			return {
				relativePath: params.relativePath,
				bytes: Buffer.byteLength(params.content, "utf8"),
				replaced: false,
			};
		},
		executeProgram: async (params: {
			handshake: string;
			onLine: (line: string) => void;
		}) => {
			if (wasmBackend !== undefined) {
				// The real Wasm backend: same RPC contract as the container,
				// host callbacks instead of OS pipes. The stub writes every
				// program to program.mjs, so that is the path to hand it.
				const handle = wasmBackend.runRpc({
					workspacePath: dir,
					relativeScriptPath: "program.mjs",
					interpreter: "node",
					args: [],
					limits: DEFAULT_SANDBOX_LIMITS,
					network: "none",
					handshake: params.handshake,
					onLine: params.onLine,
				});
				return { kind: "executed", handle } satisfies SandboxProgramOutcome;
			}
			const proc = Bun.spawn([process.execPath, scriptFile], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
			// The real SandboxService writes the handshake into the container;
			// the program waits for it before running user code.
			proc.stdin.write(params.handshake);
			const decoder = new TextDecoder();
			let buffer = "";
			void (async () => {
				for await (const chunk of proc.stdout) {
					buffer += decoder.decode(chunk as Uint8Array, { stream: true });
					let nl = buffer.indexOf("\n");
					while (nl >= 0) {
						const line = buffer.slice(0, nl);
						buffer = buffer.slice(nl + 1);
						if (line.length > 0) params.onLine(line);
						nl = buffer.indexOf("\n");
					}
				}
				if (buffer.length > 0) params.onLine(buffer);
			})();
			const done: Promise<SandboxRunResult> = proc.exited.then((exitCode) => ({
				status: exitCode === 0 ? "completed" : "failed",
				exitCode,
				stdout: "",
				stderr: "",
				truncated: false,
				durationMs: 0,
				summary:
					exitCode === 0
						? "The program completed."
						: `The program exited with code ${String(exitCode)}.`,
			}));
			const handle: SandboxRpcHandle = {
				writeFrame: (line: string) => {
					proc.stdin.write(line);
				},
				closeStdin: () => {
					proc.stdin.end();
				},
				kill: () => {
					proc.kill(9);
				},
				done,
			};
			return { kind: "executed", handle } satisfies SandboxProgramOutcome;
		},
	} as unknown as SandboxService;

	try {
		const tools = buildCodeModeTools({
			runtime,
			node,
			sandbox,
			scope: { tenantId: "t53", userId: "t53", assistantId: "t53" },
			autonomy: "supervised",
			assistantActive: true,
			allowedTools: [TOOL_REF],
		});
		const key = Object.keys(tools)[0];
		const entry = key === undefined ? undefined : tools[key];
		if (entry?.execute === undefined || typeof entry.description !== "string") {
			throw new Error("expected the code-mode tool to exist with a description");
		}
		const result = await entry.execute(
			{ language: "javascript", source: PROGRAM_SOURCE },
			{ toolCallId: "t53-call-1" } as never,
		);
		if (typeof result !== "object" || result === null) {
			throw new Error(`unexpected tool result: ${JSON.stringify(result)}`);
		}
		return {
			toolResult: result as Record<string, unknown>,
			bridgedCalls,
			toolDescription: entry.description,
		};
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

// ── token accounting ────────────────────────────────────────────────────────

export interface TurnTokens {
	/** Model-visible prompt size of this turn, in estimated tokens. */
	prompt: number;
	/** Model output of this turn, in estimated tokens. */
	completion: number;
}

export interface ModeReport {
	mode: "direct" | "code-mode";
	/** Model calls this mode needs for the task. */
	modelTurns: number;
	/** Tool calls the model itself had to make (bridge calls are not model calls). */
	modelToolCalls: number;
	/** Bridged tool calls that never cost a model turn (code mode only). */
	bridgedToolCalls: number;
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
	/** Characters of tool output that entered the model window. */
	charsIntoContext: number;
	turns: TurnTokens[];
}

/** The tool-schema block a direct call carries in every prompt. */
function directToolSchema(): string {
	return JSON.stringify({
		tools: [
			{
				name: TOOL_REF,
				description:
					"Search the collection and return the matching documents with their full text.",
				input_schema: {
					type: "object",
					properties: {
						query: { type: "string" },
						collection: { type: "string" },
						limit: { type: "integer" },
					},
					required: ["query"],
				},
			},
		],
	});
}

function callJson(query: string): string {
	return JSON.stringify({
		tool: TOOL_REF,
		args: { query, collection: COLLECTION, limit: 1 },
	});
}

/**
 * The classic loop: turn i sends the system prompt, the tool schema, the
 * query and every earlier call/result, then answers with call i. The last
 * turn answers from all six results. One call per turn — the sequential
 * shape small local models use and the shape ADR-0048 argues against.
 */
export function measureDirect(): ModeReport {
	const schema = directToolSchema();
	const head = `${SYSTEM_PROMPT}\n${schema}\nuser: ${USER_QUERY}`;
	const turns: TurnTokens[] = [];
	let history = "";
	let charsIntoContext = 0;
	for (const query of QUERIES) {
		turns.push({
			prompt: estimateTokensFromText(head + history),
			completion: estimateTokensFromText(callJson(query)),
		});
		const result = JSON.stringify(toolResultFor(query));
		charsIntoContext += result.length;
		history += `\nassistant: ${callJson(query)}\ntool: ${result}\n`;
	}
	turns.push({
		prompt: estimateTokensFromText(head + history),
		completion: estimateTokensFromText(FINAL_ANSWER),
	});
	return summarise("direct", turns, QUERIES.length, 0, charsIntoContext);
}

/**
 * Code mode: turn 1 carries the extra tool description and answers with the
 * program; turn 2 carries the program call and the bridge's result (the
 * digest) and answers. The six full tool results never appear.
 */
export function measureCodeMode(run: CodeModeRun): ModeReport {
	const schema = directToolSchema();
	const head =
		`${SYSTEM_PROMPT}\n${schema}\nrun_tool_program: ${run.toolDescription}\nuser: ${USER_QUERY}`;
	const programCall = JSON.stringify({
		tool: "run_tool_program",
		args: { language: "javascript", source: PROGRAM_SOURCE },
	});
	const toolResultText = JSON.stringify(run.toolResult);
	const turns: TurnTokens[] = [
		{
			prompt: estimateTokensFromText(head),
			completion: estimateTokensFromText(programCall),
		},
		{
			prompt: estimateTokensFromText(
				`${head}\nassistant: ${programCall}\ntool: ${toolResultText}\n`,
			),
			completion: estimateTokensFromText(FINAL_ANSWER),
		},
	];
	return summarise("code-mode", turns, 1, run.bridgedCalls.length, toolResultText.length);
}

function summarise(
	mode: ModeReport["mode"],
	turns: TurnTokens[],
	modelToolCalls: number,
	bridgedToolCalls: number,
	charsIntoContext: number,
): ModeReport {
	const promptTokens = turns.reduce((sum, t) => sum + t.prompt, 0);
	const completionTokens = turns.reduce((sum, t) => sum + t.completion, 0);
	return {
		mode,
		modelTurns: turns.length,
		modelToolCalls,
		bridgedToolCalls,
		promptTokens,
		completionTokens,
		totalTokens: promptTokens + completionTokens,
		charsIntoContext,
		turns,
	};
}

// ── report ──────────────────────────────────────────────────────────────────

export interface Comparison {
	direct: ModeReport;
	codeMode: ModeReport;
	/** `direct.totalTokens / codeMode.totalTokens`, rounded to one decimal. */
	ratio: number;
}

export async function compare(opts: RunCodeModeOptions = {}): Promise<Comparison> {
	const run = await runCodeMode(opts);
	if (run.bridgedCalls.length !== QUERIES.length) {
		throw new Error(
			`expected ${String(QUERIES.length)} bridged calls, got ${String(run.bridgedCalls.length)}`,
		);
	}
	if (run.toolResult.status !== "completed") {
		throw new Error(`code-mode run did not complete: ${JSON.stringify(run.toolResult)}`);
	}
	const direct = measureDirect();
	const codeMode = measureCodeMode(run);
	return {
		direct,
		codeMode,
		ratio: Math.round((direct.totalTokens / codeMode.totalTokens) * 10) / 10,
	};
}

function row(r: ModeReport): string {
	const label = r.mode === "direct" ? "Direct loop (one call per turn)" : "Code mode (one program)";
	return (
		`| ${label} | ${String(r.modelTurns)} | ${String(r.modelToolCalls)} ` +
		`| ${String(r.bridgedToolCalls)} | ${r.promptTokens.toLocaleString("en-US")} ` +
		`| ${r.completionTokens.toLocaleString("en-US")} | ${r.totalTokens.toLocaleString("en-US")} ` +
		`| ${r.charsIntoContext.toLocaleString("en-US")} |`
	);
}

export function renderMarkdown(c: Comparison): string {
	return [
		"| Mode | Model turns | Model tool calls | Bridged calls | Prompt tok | Completion tok | Total tok | Tool chars in window |",
		"| --- | --- | --- | --- | --- | --- | --- | --- |",
		row(c.direct),
		row(c.codeMode),
		"",
		`The code-mode run needs ${String(c.ratio)}x fewer tokens for the same task.`,
	].join("\n");
}

if (import.meta.main) {
	const jsonFlag = process.argv.indexOf("--json");
	const outPath = jsonFlag >= 0 ? process.argv[jsonFlag + 1] : undefined;
	const result = await compare({ wasm: process.argv.includes("--wasm") });
	if (outPath !== undefined) {
		await Bun.file(outPath).write(`${JSON.stringify(result, null, 2)}\n`);
		console.log(`wrote ${outPath}`);
	}
	console.log(renderMarkdown(result));
}
