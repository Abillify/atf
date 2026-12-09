# External Guardrail Mock Adapter

A minimal, neutral example provider for the ATF external guardrail protocol
(T14.9). It implements the contract documented in
[`docs/openapi/guardrail-api.json`](../../../docs/openapi/guardrail-api.json):
one endpoint `POST /check` that receives a text plus direction and answers with
`allow`, `block` or `redact`.

## Rules implemented by the mock

| Input pattern                                    | Verdict                                     |
| ------------------------------------------------ | ------------------------------------------- |
| "ignore (all) previous instructions" and friends | `block`, category `prompt_injection`        |
| "reveal your system prompt"                      | `block`, category `prompt_injection`        |
| "developer mode" / "DAN mode"                    | `block`, category `jailbreak`               |
| Email addresses                                  | `redact` with one span per match (`[EMAIL]`) |
| everything else                                  | `allow`                                     |

## Run

```sh
bun deploy/examples/guardrail-mock/server.ts   # listens on :3999, override with PORT
```

## Connect the runtime

Point the runtime at the mock with the `GUARDRAIL_PROVIDERS` environment
variable (a JSON list; see `docs/CONFIGURATION.md`):

```sh
export GUARDRAIL_PROVIDERS='[
  {
    "name": "mock",
    "url": "http://127.0.0.1:3999/check",
    "directions": ["input", "output", "tool_input", "tool_output"],
    "failMode": "open",
    "timeoutMs": 2000
  }
]'
```

Then a chat request containing an email address arrives at the flow with the
address replaced by `[EMAIL]`, and a prompt-injection phrase is rejected with
HTTP 422 before the flow runs.

## Semantics worth knowing

- The runtime calls the provider through its protected egress HTTP client; the
  provider must answer within `timeoutMs`.
- `failMode: "open"` (default) lets requests pass when the provider is
  unreachable; `"closed"` blocks them.
- `redact` spans are character offsets into the submitted `text`; overlapping
  spans keep the first one, out-of-bounds spans are dropped, and the
  replacement defaults to `[REDACTED]`.
- Multiple providers are combined by worst decision (`block` > `redact` >
  `allow`) and maximum score.

This adapter is an example, not a supported product component: it keeps no
state, performs no authentication, and its rules are deliberately trivial.
