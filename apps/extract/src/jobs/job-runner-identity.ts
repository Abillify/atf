// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-identity.ts
 *
 * Source and content identification, duplicate detection and token accounting of a job.
 *
 * Moved out of `job-runner.ts` unchanged: the functions close over the runner's
 * environment ({@link RunnerEnv}) exactly as they closed over `createJobRunner`.
 */

import type { IdentifyRequest, IdentifyResponse, PageRecord } from "@atf/extract-contract/v2";
import { RevisionTransientError } from "../revision-client.js";
import { textFingerprint } from "./fingerprint.js";
import { EMAIL_KEY, FINGERPRINT_MAX_PAGES, IDENTITY_KEY, identifyRequestFor, ingestOptionsOf, resolveVersion, type JobIdentity } from "./identity.js";
import type { JobRow } from "../persistence/types.js";
import type { JobRunOutcome } from "./worker.js";
import { DEFAULT_BACKOFF, backoffMs } from "./stage-runner.js";
import type { PreparedSource } from "./page-renderer.js";
import type { RunnerEnv } from "./job-runner-env.js";
import type { Support } from "./job-runner-support.js";

export type IdentifyStep =
  | { kind: "ok"; identity: JobIdentity }
  | { kind: "paused"; outcome: JobRunOutcome };

type IdentifyCall =
  | { kind: "ok"; response: IdentifyResponse | null }
  | { kind: "paused"; outcome: JobRunOutcome };

export function createIdentity(env: RunnerEnv, support: Support) {
  const { waitOrPause } = support;
  const { assertLive, clock, deps, events, identifier, logger, scope, store } = env;

  /**
   * Call Search's identify route. A transient failure (Search unreachable) is
   * retried in place and then pauses the job on dependency, like the emitter;
   * a permanent one (validation, auth) is logged and the job ingests without
   * identification — dedup is an optimisation, never a reason to fail an
   * ingest. `response: null` means "not identified".
   */
  async function callIdentify(
    request: IdentifyRequest,
    job: JobRow,
  ): Promise<IdentifyCall> {
    if (identifier === null) return { kind: "ok", response: null };
    const stall = { since: null as number | null };
    for (let attempt = 1; ; attempt++) {
      assertLive();
      try {
        const response = await identifier.identify({
          request,
          collection: job.collection ?? undefined,
          tenantId: job.created_by_tenant ?? undefined,
          signal: scope().signal,
        });
        return { kind: "ok", response };
      } catch (err) {
        assertLive();
        if (err instanceof RevisionTransientError) {
          logger.warn(
            { jobId: job.id, phase: request.phase, err: err.message, attempt },
            "Source identification failed; retrying",
          );
          const retryAt = new Date(
            clock().getTime() + backoffMs(attempt, DEFAULT_BACKOFF),
          );
          const paused = await waitOrPause(
            stall,
            retryAt,
            scope().signal,
            true,
          );
          if (paused !== null) return { kind: "paused", outcome: paused };
          continue;
        }
        logger.warn(
          { jobId: job.id, phase: request.phase, err },
          "Source identification rejected; ingesting without dedup",
        );
        return { kind: "ok", response: null };
      }
    }
  }

  async function identifySourcePhase(
    job: JobRow,
    dedup: ReturnType<typeof ingestOptionsOf>["dedup"],
  ): Promise<IdentifyStep> {
    const base: JobIdentity = {
      requestedReference: job.reference,
      canonicalReference: job.reference,
      decision: "unidentified",
      registered: false,
      complete: false,
    };
    const call = await callIdentify(
      identifyRequestFor(job, {
        phase: "source",
        requestedReference: job.reference,
        dedup,
      }),
      job,
    );
    if (call.kind === "paused") return call;
    if (call.response === null) return { kind: "ok", identity: base };
    return {
      kind: "ok",
      identity: {
        ...base,
        canonicalReference: call.response.canonicalReference,
        decision: call.response.decision,
        registered: true,
        ...(call.response.duplicateOf !== undefined
          ? { duplicateOf: call.response.duplicateOf }
          : {}),
      },
    };
  }

  /**
   * The content phase: read the prepared source's text (no rendering), build
   * the fingerprint, resolve the version, record an e-mail's headers, and ask
   * Search again with all of it.
   */
  async function identifyContentPhase(
    job: JobRow,
    identity: JobIdentity,
    prepared: PreparedSource,
  ): Promise<IdentifyStep> {
    const cfg = job.config as Record<string, unknown>;
    const options = ingestOptionsOf(cfg);
    let pages: string[] | null = null;
    if (prepared.readText !== undefined) {
      try {
        pages = await prepared.readText(FINGERPRINT_MAX_PAGES, scope().signal);
      } catch (err) {
        assertLive();
        logger.warn(
          { jobId: job.id, err },
          "Reading the text layer for the fingerprint failed; continuing without",
        );
      }
    }
    // A fingerprint of only the first pages of a huge document would call two
    // documents with the same beginning identical; skip it instead.
    const fingerprint =
      pages !== null && prepared.pageCount <= FINGERPRINT_MAX_PAGES
        ? textFingerprint(pages)
        : null;
    const email = prepared.native?.email;
    const version = await resolveVersion({
      // An e-mail has no document version; only an explicit one counts.
      options:
        email !== undefined
          ? {
              dedup: options.dedup,
              ...(options.version ? { version: options.version } : {}),
            }
          : options,
      firstPageText: email !== undefined ? undefined : pages?.[0],
      llm: deps.summaryClient ?? null,
      signal: scope().signal,
      onTokens: (tokens) => consumeTokens(job.id, tokens),
      onLlmError: (err) =>
        logger.warn(
          { jobId: job.id, err },
          "Version detection by the text model failed",
        ),
    });
    const title = typeof cfg.title !== "string" ? prepared.native?.title : undefined;
    if (email !== undefined || title !== undefined) {
      await store.patchJobConfig(
        job.id,
        {
          ...(email !== undefined ? { [EMAIL_KEY]: email } : {}),
          ...(title !== undefined ? { title } : {}),
        },
        scope().fence,
      );
    }

    let next: JobIdentity = {
      ...identity,
      ...(version !== undefined ? { version } : {}),
      complete: true,
    };
    if (identity.registered) {
      const call = await callIdentify(
        identifyRequestFor(job, {
          phase: "content",
          requestedReference: identity.requestedReference,
          dedup: options.dedup,
          textHash: fingerprint?.textHash,
          minhash: fingerprint?.minhash,
          messageId: email?.messageId,
          version,
        }),
        job,
      );
      if (call.kind === "paused") return call;
      if (call.response !== null) {
        next = {
          ...next,
          decision: call.response.decision,
          ...(call.response.duplicateOf !== undefined
            ? { duplicateOf: call.response.duplicateOf }
            : {}),
        };
      }
    }
    logger.info(
      {
        jobId: job.id,
        decision: next.decision,
        version: next.version,
        fingerprint: fingerprint !== null,
        duplicateOf: next.duplicateOf?.reference,
      },
      "Source identified",
    );
    return { kind: "ok", identity: next };
  }

  async function saveIdentity(
    jobId: string,
    identity: JobIdentity,
  ): Promise<void> {
    await store.patchJobConfig(
      jobId,
      { [IDENTITY_KEY]: identity },
      scope().fence,
    );
  }

  /** Book the tokens of a model call made outside a stage (version detection). */
  async function consumeTokens(jobId: string, tokens: number): Promise<void> {
    if (tokens > 0) await store.consumeJobTokens(jobId, tokens, scope().fence);
  }

  /** The text of page 1 as staged for emitting (the vision transcription). */
  async function firstPageText(jobId: string): Promise<string> {
    const row = await store.getEmitBatch(jobId, 1);
    const record = (row?.payload as { record?: PageRecord } | null | undefined)
      ?.record;
    if (record === undefined || !Array.isArray(record.blocks)) return "";
    return record.blocks
      .map((b) =>
        "text" in b ? b.text : b.type === "list" ? b.items.join("\n") : "",
      )
      .filter((t) => t !== "")
      .join("\n");
  }

  /**
   * End a job whose source is already indexed: nothing is extracted or sent.
   * The source stays registered in Search as an additional source of the
   * document it duplicates.
   */
  async function finishDuplicate(
    job: JobRow,
    identity: JobIdentity,
  ): Promise<JobRunOutcome> {
    const dup = identity.duplicateOf;
    const warning =
      `Skipped: duplicate of ${dup?.reference ?? "an indexed source"}` +
      `${dup?.filename !== undefined ? ` (${dup.filename})` : ""}, matched by ${dup?.match ?? "sha256"}`;
    if (!job.warnings.includes(warning))
      await store.appendJobWarning(job.id, warning, scope().fence);
    logger.info(
      { jobId: job.id, reference: job.reference, duplicateOf: dup },
      "Job skipped as a duplicate",
    );
    events.publish({ type: "done", jobId: job.id, status: "completed" });
    return { status: "completed" };
  }

  return { identifySourcePhase, identifyContentPhase, saveIdentity, consumeTokens, firstPageText, finishDuplicate };
}
