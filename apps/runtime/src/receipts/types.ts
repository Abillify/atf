// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Decision_Receipt payload model (Req 15.1, 15.2, 15.6).
 *
 * A Decision_Receipt attests ONE completed AI interaction: either a full chat
 * completion (`kind: "chat_completion"`) or a single tool call
 * (`kind: "tool_call"`, linked to its parent completion receipt via
 * `parent_receipt_id`). The payload is CBOR-encoded and signed as COSE_Sign1
 * (see `receipt-builder.ts`).
 *
 * PII constraint (Req 15.6): the payload carries NO personal data in clear
 * text — only hashes, counts, types, ids and structural metadata. Retrieval
 * sources list chunk ids, never chunk text; PII proof lists types and counts
 * without values; content appears only as SHA-256 hashes.
 */

/** Type URI placed in the COSE protected header and the payload. */
export const DECISION_RECEIPT_TYPE = "atf.decision-receipt";

/** Payload schema version — bump on incompatible field changes. */
export const DECISION_RECEIPT_VERSION = 1;

/** What a receipt attests. */
export type DecisionReceiptKind =
  | "chat_completion"
  | "tool_call"
  /**
   * One governed proxy-endpoint call (T14.14): an embeddings, images or rerank
   * request served without a flow. Same payload shape, so a verifier needs no
   * new logic — only the `flow_id` marker `proxy/<endpoint>` is new.
   */
  | "proxy_endpoint"
  /** One session of an external agent (ADR 0049): no flow, `flow_id` is `agent/<profile>`. */
  | "agent_session";

/** SHA-256 hex digests over the policy artifacts in force at execution time. */
export interface ReceiptPolicyHashes {
  /**
   * Hash over the canonical JSON of the resolved flow definition (the prompt
   * template and node configuration). `null` when the definition was not
   * reachable at build time (documented gap, never a fabricated digest).
   */
  prompt_template: string | null;
  /**
   * Hash over the canonical JSON of the active tool-authorization policy, or
   * the documented marker `atf:tool-authz:noop` / `atf:tool-authz:deny-all`
   * when no real policy was loaded.
   */
  tool_authz: string;
  /**
   * Hash over the canonical JSON of the active compliance policy, or the
   * marker `atf:compliance:none` when no policy is loaded.
   */
  compliance: string;
}

/** One model/provider pair observed in the execution (Req 15.2). */
export interface ReceiptModelUsage {
  model: string;
  /** Provider prefix of `model` ("openai" for "openai/gpt-4o"); null when unqualified. */
  provider: string | null;
}

/**
 * PII-tokenization proof (Req 15.2): types and counts WITHOUT any values.
 * Mirrors `PiiVaultActionSummary` from `graph/pii-vault.ts`.
 */
export interface ReceiptPiiProof {
  total_tokenized: number;
  by_type: Record<string, number>;
  by_detector: Record<string, number>;
}

/** One RAG retrieval source with its revision provenance (Req 15.2). */
export interface ReceiptRetrievalSource {
  collection: string;
  retrieved: number;
  /** Chunk ids returned by the retrieval call — never chunk text. */
  chunk_ids: string[];
  /**
   * Revision ids carried in the chunk metadata when the retrieval backend
   * supplies them (`revision_id` / `metadata.revision_id`); empty otherwise.
   */
  revision_ids: string[];
}

/**
 * One recorded decision inside an approval's sealed evidence (ADR 0060
 * point 7). Raw identifiers never enter a receipt: `subject` is the
 * verified-subject digest, `ids` hold the SHA-256 of each verified raw
 * identifier — both are salted on top by `commitReceiptPayload`, so
 * `atf-verify` can re-run the quorum (equality, dedup, deny-wins) on the
 * sealed values without learning who decided.
 */
export interface ReceiptApprovalVote {
  /** Verified-subject digest of the decider; null when anonymous. */
  subject: string | null;
  /** SHA-256 of each verified raw identifier, sorted. Empty when none. */
  ids: string[];
  tenant: string | null;
  /** Authority strings the decider held — needed to re-check `scope`. */
  scopes: string[];
  decision: "approved" | "denied";
  /** ISO-8601 time of this decision (per-approver time). */
  at: string;
  /** True when the vote arrived over the one-click capability link. */
  capability_link?: true;
  /** True for a service identity (never an approver — verify re-checks). */
  service?: true;
  /** WebAuthn credential id of a signed vote (ADR 0055). */
  credential_id?: string;
}

/** The requester side of the sealed quorum evidence, hashed like the votes. */
export interface ReceiptApprovalRequester {
  subject: string | null;
  ids: string[];
  tenant: string | null;
}

/** One resolved human approval in the approval chain (Req 15.2). */
export interface ReceiptApproval {
  id: string;
  approved: boolean;
  tool: string | null;
  /** Approver identifier (reviewer id / subject), null when unknown. */
  approver: string | null;
  /** SHA-256 over the canonical JSON of the approval record fields. */
  evidence_hash: string;
  /** True when the approval settled by timeout auto-deny. */
  timed_out?: true;
  /**
   * Effective approver rule that was in force (ADR 0060 point 7), readable —
   * it names no identity. Absent on receipts written before per-tool rules.
   */
  rule?: { approvers: "self" | "other" | { min: number }; scopes: string[] };
  /** Requester identity, hashed. Absent when the runtime recorded none. */
  requester?: ReceiptApprovalRequester;
  /**
   * Every recorded decision with its time, hashed (per-approver evidence).
   * Absent when the runtime recorded none (pre-quorum receipts, or a timeout
   * auto-deny where nobody voted).
   */
  decisions?: ReceiptApprovalVote[];
}

/** Reference to one tool call, content reduced to hashes (Req 15.1, 15.6). */
export interface ReceiptToolCallRef {
  /** Tool-call id assigned by the LLM (or synthetic id for retrieval). */
  id: string;
  /** Full tool reference, e.g. "myserver/tool" or "retrieval/my-collection". */
  name: string;
  /** Graph node that made the call. */
  node_id: string;
  /** SHA-256 over the canonical JSON of the (tokenized) call arguments. */
  argument_hash: string;
  /** SHA-256 over the canonical JSON of the tool result; empty string when null. */
  result_hash: string;
  is_error: boolean;
  /**
   * The platform refused the call and the tool never ran. Additive: receipts
   * from before 0.41 do not tell a refused call from a failed one.
   */
  refused?: true;
  /** ISO-8601 timestamp when the call was initiated. */
  called_at: string;
}

/** Cost ledger of the execution (Req 15.2). */
export interface ReceiptCost {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** Sum of per-node estimated USD cost; 0 when unpriced. */
  usd: number;
}

/**
 * Where a grounding verdict came from (T3.5, ADR-0046). `kind` is the
 * verifier backend (`"nli-http" | "llm" | "lexical"`), kept as `string` so
 * this module stays free of imports from the claims package.
 */
export interface ReceiptGroundingVerifier {
  kind: string;
  model: string;
}

/**
 * The passage a grounding verdict was based on (T3.5). Reference metadata
 * only — the passage text never enters the receipt; it is attested through
 * {@link ReceiptGroundingClaim.evidence_hash} so a holder with the document
 * can re-check it (`atf-verify --check-evidence`).
 */
export interface ReceiptGroundingEvidenceRef {
  /** Name of the origin: citation title, tool name or `base_ref`. */
  source: string;
  document_id: string | null;
  chunk_id: string | null;
  char_start: number | null;
  char_end: number | null;
}

/**
 * One attested claim (T3.5). The claim text itself is NOT in the receipt
 * (PII constraint, Req 15.6) — only its SHA-256, so a holder who knows the
 * answer can confirm which claim a verdict refers to without the receipt
 * leaking content.
 */
export interface ReceiptGroundingClaim {
  /** SHA-256 hex over the claim text (UTF-8). */
  claim_hash: string;
  verdict: "supported" | "contradicted" | "unverifiable";
  /** Verifier confidence in [0,1]; for `lexical` the support fraction. */
  score: number;
  /** Passage the verdict was based on; null when there was none. */
  evidence_ref: ReceiptGroundingEvidenceRef | null;
  /** SHA-256 hex over the evidence passage text; null with no passage. */
  evidence_hash: string | null;
}

/**
 * Claim-level grounding attestation (`GROUNDEDNESS_TYPE=claims`, T3.5).
 * Present when the claims answer stage ran for this execution's answer;
 * `null` on every receipt where it did not (all other groundedness types,
 * lexical fallbacks, and every deployment without the claims stage).
 */
export interface ReceiptGrounding {
  verifier: ReceiptGroundingVerifier;
  /** One entry per claim, in answer order. */
  claims: ReceiptGroundingClaim[];
  /** Share of supported claims over those that could be assessed. */
  supported_ratio: number;
  /**
   * The error bound the abstention gate worked under (ADR 0083). Absent when no
   * calibration is configured or when it does not cover this answer.
   */
  bound?: ReceiptGroundingBound;
}

/**
 * P(an answer is delivered and wrong) <= `alpha`, over answers exchangeable
 * with the calibration answers. A statement about the procedure, not about the
 * answer in this receipt.
 */
export interface ReceiptGroundingBound {
  method: "conformal-risk-control";
  claim: "delivered_and_wrong";
  alpha: number;
  /** Delivered only above this score. */
  threshold: number;
  calibration_answers: number;
  /** Digest of the `atf.grounding-calibration/1` document. */
  calibration_digest: string;
  valid_until: string;
}

/**
 * One argument an origin policy checked on a tool call (T4.6). The VALUE of
 * the argument is never in the receipt (PII constraint, Req 15.6) — only its
 * resolved origin and the SHA-256 hex of each registered source ref, so a
 * holder who knows the sources can confirm the provenance without the
 * receipt leaking content or even the argument name's data (the `arg` is the
 * rule-written address, e.g. `recipient`, not a value).
 */
export interface ReceiptInformationFlowArg {
  /** The addressed argument (name or dotted path), as written in the rule. */
  arg: string;
  /** Origin the value resolved to at enforcement time. */
  origin: "trusted" | "untrusted" | "unknown";
  /** SHA-256 hex over each registered source ref; empty for `trusted`. */
  sources_hashes: string[];
  /**
   * What became of this argument: `allowed` when its origin satisfied the
   * rule; otherwise the outcome the violation produced — `approved` / `denied`
   * through the approval gate, `no_gate` when no gate was configured.
   */
  decision: "allowed" | "approved" | "denied" | "no_gate";
  /** ID of the rule that addressed the argument. */
  rule: string;
}

/**
 * One tool call an argument policy evaluated (T4.6, ADR-0047): the tool
 * reference and one entry per rule-addressed argument the call carried.
 */
export interface ReceiptInformationFlowEntry {
  /** Full tool reference, e.g. `crm/update`. */
  tool_ref: string;
  /** Graph node that made the call. */
  node_id: string;
  /** Every rule-addressed argument present on the call, in rule order. */
  args: ReceiptInformationFlowArg[];
}

/** One research: how many documents, what became of them, and was it all. */
export interface ReceiptResearch {
  node_id: string;
  source_tool: string;
  listed: number;
  used: number;
  excluded: number;
  open: number;
  complete: boolean;
  stop_reason: string;
  /**
   * SHA-256 over the canonical JSON of the document list (`ResearchDocument[]`
   * in `graph/agent-harness/research-coverage.ts`); "" when there is none.
   */
  documents_hash: string;
}

/**
 * The complete Decision_Receipt payload. Every field is CBOR-encodable
 * (strings, numbers, booleans, null, arrays, string-keyed maps). `undefined`
 * never appears — absent values are `null` or empty collections.
 */
export interface DecisionReceiptPayload {
  receipt_id: string;
  typ: typeof DECISION_RECEIPT_TYPE;
  version: number;
  kind: DecisionReceiptKind;
  /** For `tool_call` receipts: the id of the enclosing chat-completion receipt. */
  parent_receipt_id: string | null;
  execution_id: string;
  /** Tenant (client id) scope of the execution; null when unauthenticated. */
  tenant_id: string | null;
  flow_id: string;
  flow_version: string | null;
  status: "completed" | "error";
  policy_hashes: ReceiptPolicyHashes;
  models: ReceiptModelUsage[];
  pii: ReceiptPiiProof | null;
  retrieval_sources: ReceiptRetrievalSource[];
  approvals: ReceiptApproval[];
  tool_calls: ReceiptToolCallRef[];
  cost: ReceiptCost;
  started_at: string;
  finished_at: string;
  /** SHA-256 over the response content (chat completion) or tool result. */
  response_hash: string;
  /**
   * Claim-level grounding attestation (T3.5, ADR-0046). Additive: `null`
   * when the claims answer stage did not run, so receipts issued before and
   * after this field carry the same information for every deployment that
   * does not use `GROUNDEDNESS_TYPE=claims`. Only the `chat_completion`
   * receipt carries it — tool-call receipts attest the call, not the answer.
   */
  grounding: ReceiptGrounding | null;
  /**
   * Argument-provenance attestation (T4.6, ADR-0047). Additive: `null` when
   * no argument policy evaluated a tool call in this execution, so receipts
   * issued before and after this field carry the same information for every
   * deployment without `argumentRules`. The `chat_completion` receipt carries
   * every evaluated call in execution order; a `tool_call` receipt carries
   * only its own call's entry (or `null` when its call was not evaluated).
   */
  information_flow: ReceiptInformationFlowEntry[] | null;
  /**
   * What a coverage-queue research did with the documents it was given. Only
   * on receipts of executions that ran one.
   */
  research?: ReceiptResearch[];
  /**
   * `hmac-sha256` when the content hashes, approvers and evidence sources are
   * salted commitments (`commitments.ts`). Absent on receipts issued before
   * 0.35, whose hashes are plain SHA-256.
   */
  commitment?: string;
  /**
   * Content digest (`sha256:<hex>`, ADR-0069 D6) of the flow AI-BOM in force
   * at execution time — signature- and timestamp-independent, so it matches
   * the `X-AIBOM-Digest` of the same revision. Additive: absent on receipts
   * issued before AI-BOM and when no AI-BOM binding is configured, so their
   * bytes stay unchanged.
   */
  aibom_digest?: string;
}

/** A receipt after signing: payload plus the COSE_Sign1 wire form. */
export interface SignedDecisionReceipt {
  payload: DecisionReceiptPayload;
  /** Serialized CBOR COSE_Sign1 (RFC 9052 4-element array). */
  coseBytes: Uint8Array;
}
