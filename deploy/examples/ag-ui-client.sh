#!/usr/bin/env bash
# SPDX-License-Identifier: Elastic-2.0
# SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

# A minimal AG-UI client for the quickstart stack (no framework, no SDK):
# curl for the transport, bun for the SSE parsing — the same two tools tour.sh
# already requires. It exists to make the AG-UI binding of ATF Runtime
# (docs: ../../docs/AG-UI.md) concrete end to end:
#
#   1. start a run over POST /v1/ag-ui and consume the AG-UI event stream
#      (RUN_STARTED, TEXT_MESSAGE_*, TOOL_CALL_*, CUSTOM, …) until its
#      terminal event;
#   2. the flow pauses on a gated tool call, so the run ends with
#      RUN_FINISHED outcome=interrupt — the interrupt id IS the approval id;
#   3. the decision goes through the approval API, never through the AG-UI
#      stream (ADR 0072 decision 4): on this unauthenticated quickstart that
#      is the open reviewer plane, POST /monitoring/approvals/:id;
#   4. a resume run (re-attach to the still-pending execution) is attempted
#      and — on this stack — refused with 401, because resume is caller-scoped
#      and AUTHN_MODE=disabled produces no caller identity. The refusal is the
#      fail-closed rule working, not a bug; see the note at the end.
#
# Run it against the quickstart (deploy/examples/README.md):
#
#   docker compose --env-file .env.example -f compose.yaml up -d --wait
#   ./ag-ui-client.sh
#
# Exit code 0: the run finished, or the interrupt was decided and observed.
# Exit code 1: RUN_ERROR, a dead transport, or a decision that never landed.

set -euo pipefail

runtime="http://127.0.0.1:3000"
model="tool-use-with-approval"
message="My invoice PDF will not upload, please help."
approve="true"
max_time=120

usage() {
	echo "usage: ag-ui-client.sh [--runtime URL] [--model FLOW] [--message TEXT] [--deny]"
	echo "  --deny  answer the interrupt with a denial instead of an approval"
	echo "Runs one AG-UI turn against the quickstart stack; see the header of this file."
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--runtime) runtime="$2"; shift 2 ;;
		--model) model="$2"; shift 2 ;;
		--message) message="$2"; shift 2 ;;
		--deny) approve="false"; shift ;;
		-h | --help) usage; exit 0 ;;
		*) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
	esac
done

command -v curl >/dev/null || { echo "needs curl" >&2; exit 2; }
command -v bun >/dev/null || { echo "needs bun (https://bun.sh)" >&2; exit 2; }

outdir="$(mktemp -d)"
trap 'rm -rf "$outdir"' EXIT

say() { printf '%s\n' "$*"; }

# ---------------------------------------------------------------------------
# The SSE consumer: reads AG-UI frames on stdin, prints them readably, and
# writes a one-line summary (terminal event, interrupt id) to $AGUI_SUMMARY.
#
# Frame grammar (the whole client, deliberately): frames are separated by a
# blank line; `:` lines are comments (keepalives) and carry no event; `id:`
# lines are replay coordinates this minimal client does not use; every `data:`
# line holds exactly one event JSON. `[DONE]` is the inner chat protocol's
# sentinel and never reaches an AG-UI client.
# ---------------------------------------------------------------------------
parse_stream() { # <summary file>
	AGUI_SUMMARY="$1" bun -e "$(
		cat <<'JS'
const summary = { terminal: "none", outcome: "none" };
let buf = "";
const dec = new TextDecoder();
const out = (s) => process.stdout.write(s);

// One SSE frame -> zero or one printed event. A frame is a block of lines
// separated by a blank line; `:` lines are comments, `id:` lines replay
// coordinates, and `data:` carries the event JSON.
const handle = (frame) => {
	let data = "";
	for (const line of frame.split("\n")) {
		if (line.startsWith(":")) continue; // keepalive comment
		if (line.startsWith("data:")) data += line.slice(5).trimStart();
	}
	if (data === "") {
		// Not an event frame — on a refused request this is the JSON error body
		// the server sent instead of a stream. Keep a little of it to print.
		if (frame.trim() !== "") summary.raw = ((summary.raw ?? "") + frame.trim()).slice(0, 300);
		return;
	}
	let ev;
	try {
		ev = JSON.parse(data);
	} catch {
		summary.raw = ((summary.raw ?? "") + data).slice(0, 300);
		return;
	}
	switch (ev.type) {
		case "RUN_STARTED":
			out(`run started: thread=${ev.threadId} run=${ev.runId} protocol=${ev.protocolVersion}\n`);
			break;
		case "TEXT_MESSAGE_CONTENT":
			out(ev.delta);
			break;
		case "TEXT_MESSAGE_END":
			out("\n");
			break;
		case "REASONING_MESSAGE_START":
			out("reasoning: ");
			break;
		case "REASONING_MESSAGE_CONTENT":
			out(ev.delta);
			break;
		case "REASONING_MESSAGE_END":
			out("\n");
			break;
		case "TOOL_CALL_START":
			out(`tool call: ${ev.toolCallName} (${ev.toolCallId})\n`);
			break;
		case "TOOL_CALL_ARGS":
			out(`  args: ${ev.delta}\n`);
			break;
		case "TOOL_CALL_RESULT":
			out(`  result: ${ev.content}\n`);
			break;
		case "STATE_SNAPSHOT":
			out(`state: ${JSON.stringify(ev.snapshot)}\n`);
			break;
		case "STATE_DELTA":
			out(`state delta: ${JSON.stringify(ev.delta)}\n`);
			break;
		case "CUSTOM":
			out(`custom ${ev.name}: ${JSON.stringify(ev.value)}\n`);
			break;
		case "RUN_FINISHED": {
			summary.terminal = "finished";
			if (ev.outcome?.type === "interrupt") {
				summary.outcome = "interrupt";
				summary.interrupts = (ev.outcome.interrupts ?? []).map((it) => ({
					id: it.id,
					tool: it.toolCallId,
					message: it.message,
				}));
			} else {
				summary.outcome = "success";
				if (ev.result?.usage !== undefined) summary.usage = ev.result.usage;
			}
			break;
		}
		case "RUN_ERROR":
			summary.terminal = "error";
			summary.outcome = "error";
			summary.error = ev.message;
			break;
	}
};

for await (const chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true });
	let i;
	while ((i = buf.indexOf("\n\n")) >= 0) {
		handle(buf.slice(0, i));
		buf = buf.slice(i + 2);
	}
}
// A refused request answers one JSON body with no trailing blank line.
if (buf.trim() !== "") handle(buf);
await Bun.write(process.env.AGUI_SUMMARY, JSON.stringify(summary));
JS
	)"
}

run_stream() { # <summary file> <request json>
	# No --fail: a pre-run refusal (4xx) carries a JSON body, not a stream, and
	# the parser keeps a piece of it for the error report. The status line from
	# the header dump decides; transport errors still fail the pipeline.
	curl -sS -N --max-time "$max_time" -D "$outdir/run.heads" \
		-X POST "$runtime/v1/ag-ui" \
		-H 'content-type: application/json' \
		-H 'accept: text/event-stream' \
		-d "$2" | parse_stream "$1"
}

json_escape() { printf '%s' "$1" | bun -e 'process.stdout.write(JSON.stringify(await Bun.stdin.text()));'; }

thread_id="agui-client-$(date +%s)"

# ---------------------------------------------------------------------------
# 1. Start a run and consume its event stream.
# ---------------------------------------------------------------------------
say "== 1. POST /v1/ag-ui (model: $model)"
body=$(
	cat <<EOF
{
  "threadId": "$thread_id",
  "runId": "$(bun -e 'process.stdout.write(crypto.randomUUID())')",
  "protocolVersion": "1.0",
  "messages": [{ "id": "m1", "role": "user", "content": $(json_escape "$message") }],
  "forwardedProps": { "model": $(json_escape "$model") }
}
EOF
)
run_stream "$outdir/summary.json" "$body" || {
	say "the request could not reach $runtime — is the quickstart stack up?"
	exit 1
}

# Errors BEFORE a run starts are plain HTTP status codes (1.0 binding), never
# events — check the status line the stream would not have carried.
status="$(head -n 1 "$outdir/run.heads" 2>/dev/null | awk '{print $2}')"
if [[ -n "$status" && "$status" != "200" ]]; then
	say "HTTP $status — the server refused before the run started (pre-run errors"
	say "are status codes, not events):"
	bun -e 'const d = await Bun.file(process.argv[1]).json(); process.stdout.write((d.raw ?? "") + "\n");' "$outdir/summary.json"
	exit 1
fi

terminal="$(bun -e 'process.stdout.write((await Bun.file(process.argv[1]).json()).terminal)' "$outdir/summary.json")"
outcome="$(bun -e 'process.stdout.write((await Bun.file(process.argv[1]).json()).outcome)' "$outdir/summary.json")"

if [[ "$terminal" == "error" ]]; then
	say "RUN_ERROR: $(bun -e 'process.stdout.write((await Bun.file(process.argv[1]).json()).error ?? "")' "$outdir/summary.json")"
	exit 1
fi
if [[ "$terminal" == "none" ]]; then
	say "the stream ended without a terminal event — a closed connection is not success."
	exit 1
fi
if [[ "$outcome" == "success" ]]; then
	say "== run finished without an interrupt; nothing to decide."
	exit 0
fi

# ---------------------------------------------------------------------------
# 2. The run ended on an approval interrupt. The interrupt id is the approval
#    id; the decision belongs to the approval API, never to this stream.
# ---------------------------------------------------------------------------
approval_id="$(
	bun -e 'const d = await Bun.file(process.argv[1]).json(); process.stdout.write(d.interrupts?.[0]?.id ?? "");' \
		"$outdir/summary.json"
)"
[[ -n "$approval_id" ]] || { say "interrupt without an id — cannot decide"; exit 1; }
say
say "== 2. run parked on approval $approval_id"
say "    deciding via POST /monitoring/approvals/$approval_id (quickstart reviewer plane,"
say "    open because MONITORING_AUTH=false; a real deployment decides through the"
say "    authenticated inbox or, for the caller themself, /v1/approvals/mine/:id/decide)"

decision_json="{\"approved\":$approve,\"by\":\"ag-ui-client.sh\",\"reason\":\"AG-UI example client\"}"
curl -sS --fail-with-body --max-time 30 \
	-X POST "$runtime/monitoring/approvals/$approval_id" \
	-H 'content-type: application/json' \
	-d "$decision_json" -o "$outdir/decision.json"
say "    decision posted: approved=$approve"

# The decision settles the still-running execution; confirm it landed.
landed="false"
deadline=$((SECONDS + 30))
while [[ $SECONDS -lt $deadline ]]; do
	curl -sS --fail-with-body --max-time 10 "$runtime/monitoring/approvals" -o "$outdir/resolved.json" || true
	landed="$(
		AGUI_ID="$approval_id" SRC="$outdir/resolved.json" AGUI_EXPECT="$approve" bun -e 'const d = await Bun.file(process.env.SRC).json();
const a = (d.resolved ?? []).find((x) => x.id === process.env.AGUI_ID);
const expected = process.env.AGUI_EXPECT === "true";
process.stdout.write(a !== undefined && a.approved === expected ? "true" : "false");'
	)"
	[[ "$landed" == "true" ]] && break
	sleep 1
done
if [[ "$landed" == "true" ]]; then
	say "    recorded: the approval resolved as $( [[ "$approve" == "true" ]] && echo approved || echo denied )."
else
	say "    the approval did not show up as resolved within 30s."
	exit 1
fi

# ---------------------------------------------------------------------------
# 3. Resume (ADR 0072 decision 4): a resume run re-attaches to the pending
#    execution and OBSERVES it — it never decides. It is caller-scoped like
#    /v1/approvals/mine, so it needs a verified caller identity. This
#    quickstart runs AUTHN_MODE=disabled, which produces none: the 401 below
#    is the fail-closed rule working. Against an authenticated deployment the
#    same request streams STATE_SNAPSHOT/CUSTOM atf:approval_progress events
#    until the approval settles, then ends with RUN_FINISHED.
# ---------------------------------------------------------------------------
say
say "== 3. resume attempt (expected to be refused on this unauthenticated stack)"
resume_body=$(
	cat <<EOF
{
  "threadId": "$thread_id",
  "runId": "$(bun -e 'process.stdout.write(crypto.randomUUID())')",
  "resume": [{ "interruptId": $(json_escape "$approval_id"), "status": "resolved" }]
}
EOF
)
status="$(curl -sS --max-time 30 -o "$outdir/resume.out" -w '%{http_code}' \
	-X POST "$runtime/v1/ag-ui" \
	-H 'content-type: application/json' \
	-d "$resume_body")"
if [[ "$status" == "200" ]]; then
	# Authenticated deployment: consume the observation stream.
	parse_stream "$outdir/resume-summary.json" <"$outdir/resume.out"
else
	say "    HTTP $status — as designed: with AUTHN_MODE=disabled there is no"
	say "    caller identity to scope the resume to, so the route refuses rather"
	say "    than letting an anonymous caller observe someone's approval."
	say "    (Same reason SSE replay via Last-Event-ID is off on this stack.)"
fi

say
say "done. The AG-UI stream carried the run and its interrupt; the decision went"
say "through the approval API; the resume stays observation-only. Protocol details:"
say "docs/AG-UI.md."
