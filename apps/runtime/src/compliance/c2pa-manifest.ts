// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * C2PA manifest content for generated images (WS15-T03, ADR 0071).
 *
 * Pure builder: it turns what actually happened at generation time (model,
 * timestamp, the decision receipt this asset is linked to) into the manifest
 * JSON the `c2patool` sidecar signs. No I/O, no clock dependency when a
 * timestamp is supplied, no image bytes — the sidecar contract (ADR 0071
 * decision 2) takes the asset and this JSON and returns the signed asset.
 *
 * Content rules (ADR 0071 decision 4, C2PA 2.3):
 * - one `c2pa.created` action in a `c2pa.actions.v2` assertion, declared as
 *   `trainedAlgorithmicMedia` (the content was produced by a generative
 *   model, not captured);
 * - the resolved model id as the action's software agent;
 * - the generation timestamp as the action's `when`;
 * - a custom `io.atf.receipt` assertion carrying the proxy receipt id and its
 *   response hash, so a verifier holding the asset can find the Decision_Receipt
 *   that attests the call (WS15-T07);
 * - NO prompt content, ever: prompts may hold PII and are covered by the
 *   vault/receipt separation. The input type has no prompt field, so a prompt
 *   cannot reach a manifest without a type change here.
 *
 * The shapes here are not guesses: WS15-T06 validates the emitted manifest
 * against the pinned `c2patool` reference binary (see
 * `__tests__/c2pa-reference-validator.test.ts`). That is how
 * `claim_generator_info` became an array — the C2PA core spec types it as a
 * sequence of ClaimInfo, and `c2patool` rejects a map outright
 * ("invalid type: map, expected a sequence").
 */

import { z } from "zod";
import { version as runtimeVersion } from "../../package.json";

/** IPTC digital source type for AI-generated media (C2PA 2.3 required URI). */
export const C2PA_DIGITAL_SOURCE_TYPE =
  "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia";

/** Label of the ATF receipt-linkage assertion (valid entity-component per spec). */
export const ATF_RECEIPT_ASSERTION_LABEL = "io.atf.receipt";

/** The actions assertion label current as of C2PA 2.x. */
export const C2PA_ACTIONS_ASSERTION_LABEL = "c2pa.actions.v2";

/** Builder input — deliberately narrower than "everything the route knows". */
const ManifestInputSchema = z.object({
  /** Resolved model id, e.g. the entry's model (provider prefix allowed). */
  model: z.string().min(1),
  /** Decision_Receipt id this asset is linked to. */
  receiptId: z.string().min(1),
  /**
   * The receipt's `response_hash` (canonical SHA-256 of the attested answer).
   * Optional: a receipt without a response view still links by id.
   */
  responseHash: z.string().min(1).optional(),
  /** Generation time; defaults to now. RFC 3339 with offset accepted. */
  timestamp: z.string().datetime({ offset: true }).optional(),
});

export type C2paManifestInput = z.input<typeof ManifestInputSchema>;

/** Shape of the emitted manifest, validated on the way out. */
export const C2paManifestSchema = z.object({
  // A sequence per C2PA 2.x (ClaimInfo[]); `c2patool` refuses a map here.
  claim_generator_info: z.array(
    z.object({
      name: z.string(),
      version: z.string(),
    }),
  ),
  assertions: z.array(
    z.discriminatedUnion("label", [
      z.object({
        label: z.literal(C2PA_ACTIONS_ASSERTION_LABEL),
        data: z.object({
          actions: z.array(
            z.object({
              action: z.literal("c2pa.created"),
              when: z.string(),
              softwareAgent: z.object({ name: z.string() }),
              digitalSourceType: z.literal(C2PA_DIGITAL_SOURCE_TYPE),
            }),
          ),
        }),
      }),
      z.object({
        label: z.literal(ATF_RECEIPT_ASSERTION_LABEL),
        data: z.object({
          receipt_id: z.string(),
          response_hash: z.string().optional(),
        }),
      }),
    ]),
  ),
});

export type C2paManifest = z.infer<typeof C2paManifestSchema>;

/**
 * Build the manifest object the sidecar signs. Throws a `ZodError` on invalid
 * input (empty model/receipt id, malformed timestamp) — callers map that to a
 * visible `C2PA_UNAVAILABLE`-style failure, never to a silently unsigned asset.
 */
export function buildC2paManifest(input: C2paManifestInput): C2paManifest {
  const parsed = ManifestInputSchema.parse(input);
  const manifest = {
    // Recorded so future readers can tell which ATF build produced an asset
    // (ADR 0071 decision 1). Array form: required by the reference validator.
    claim_generator_info: [{ name: "atf-runtime", version: runtimeVersion }],
    assertions: [
      {
        label: C2PA_ACTIONS_ASSERTION_LABEL,
        data: {
          actions: [
            {
              action: "c2pa.created",
              when: parsed.timestamp ?? new Date().toISOString(),
              softwareAgent: { name: parsed.model },
              digitalSourceType: C2PA_DIGITAL_SOURCE_TYPE,
            },
          ],
        },
      },
      {
        label: ATF_RECEIPT_ASSERTION_LABEL,
        data: {
          receipt_id: parsed.receiptId,
          ...(parsed.responseHash !== undefined
            ? { response_hash: parsed.responseHash }
            : {}),
        },
      },
    ],
  };
  // Round-trip through the output schema: the emitted document must satisfy
  // the same shape a verifier would parse, so a refactor cannot quietly emit
  // a manifest the sidecar or a validator would reject.
  return C2paManifestSchema.parse(manifest);
}

/** Deterministic JSON encoding of the manifest for the sidecar request. */
export function buildC2paManifestJson(input: C2paManifestInput): string {
  return JSON.stringify(buildC2paManifest(input));
}
