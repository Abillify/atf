// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Signed approvals (ADR 0055): an approval counts only with a WebAuthn
 * assertion over exactly the call it is about.
 *
 * Without it, "Jane approved this" means that the Runtime says so: whoever
 * holds an operator token, or the Runtime itself, could have. With it, the
 * audit log carries a signature from Jane's security key over the hash of the
 * tool and its arguments, checkable by anyone who has her public key.
 *
 * Keys are enrolled by the administrator, in a file. The browser cannot add
 * one: an attacker with a stolen operator session would enrol their own.
 */

import {
  createHash,
  createPublicKey,
  type KeyObject,
  verify,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { canonicalizeJson } from "@atf/erasure-contract";
import { z } from "zod";
import type {
  ApprovalDecision,
  ApprovalDecisionOutcome,
  ApprovalProgressListener,
  ApprovalRegistry,
  ApprovalSignature,
  PendingApproval,
} from "../graph/approval-gate.js";

const b64u = z
  .string()
  .min(1)
  .max(8_192)
  .regex(/^[A-Za-z0-9_-]+$/);

export const ApprovalSignatureSchema = z
  .object({
    credentialId: b64u,
    authenticatorData: b64u,
    clientDataJSON: b64u,
    signature: b64u,
  })
  .strict();

const ConfigSchema = z
  .object({
    /** Domain of the Control UI the keys are registered for. */
    rpId: z.string().min(1),
    /** Origins the Control UI is opened under, e.g. `https://control.example.org`. */
    origins: z.array(z.string().url()).min(1),
    credentials: z
      .array(
        z
          .object({
            id: b64u,
            /** Operator name, subject or e-mail, as the Runtime sees it. */
            subject: z.string().min(1),
            /** SubjectPublicKeyInfo, base64url: `response.getPublicKey()`. */
            publicKey: b64u,
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export interface ApprovalSigning {
  challenge: string;
  rpId: string;
  credentialIds: string[];
}

export type SignatureCheck =
  | { ok: true; subject: string }
  | { ok: false; reason: string };

export interface ApprovalVerifier {
  /** What the browser needs to sign this approval. */
  signing(pending: PendingApproval): ApprovalSigning;
  verify(
    pending: PendingApproval,
    signature: ApprovalSignature,
  ): SignatureCheck;
}

/** What is signed: everything that decides what will happen. */
export function approvalChallenge(pending: PendingApproval): string {
  return createHash("sha256")
    .update(
      canonicalizeJson({
        type: "atf.approval.v1",
        id: pending.id,
        execution_id: pending.executionId,
        tool: pending.tool,
        args: pending.args,
        tenant_id: pending.tenantId ?? null,
      }),
      "utf8",
    )
    .digest("base64url");
}

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;

export function createApprovalVerifier(raw: unknown): ApprovalVerifier {
  const config = ConfigSchema.parse(raw);
  const rpIdHash = createHash("sha256").update(config.rpId, "utf8").digest();
  const credentials = new Map<string, { subject: string; key: KeyObject }>();
  for (const c of config.credentials) {
    if (credentials.has(c.id))
      throw new Error(`credential ${c.id} is listed twice`);
    const key = createPublicKey({
      key: Buffer.from(c.publicKey, "base64url"),
      format: "der",
      type: "spki",
    });
    const supported =
      key.asymmetricKeyType === "ed25519" ||
      (key.asymmetricKeyType === "ec" &&
        key.asymmetricKeyDetails?.namedCurve === "prime256v1");
    if (!supported)
      throw new Error(`credential ${c.id} is neither ES256 nor Ed25519`);
    credentials.set(c.id, { subject: c.subject, key });
  }
  return {
    signing: (pending) => ({
      challenge: approvalChallenge(pending),
      rpId: config.rpId,
      credentialIds: [...credentials.keys()],
    }),
    verify(pending, s) {
      const refuse = (reason: string): SignatureCheck => ({
        ok: false,
        reason,
      });
      const credential = credentials.get(s.credentialId);
      if (credential === undefined)
        return refuse("the security key is not enrolled");
      const clientData = Buffer.from(s.clientDataJSON, "base64url");
      let client: {
        type?: unknown;
        challenge?: unknown;
        origin?: unknown;
        crossOrigin?: unknown;
      };
      try {
        client = JSON.parse(clientData.toString("utf8")) as typeof client;
      } catch {
        return refuse("the signature is malformed");
      }
      if (
        client === null ||
        typeof client !== "object" ||
        client.type !== "webauthn.get"
      )
        return refuse("the signature is malformed");
      if (client.challenge !== approvalChallenge(pending))
        return refuse("the signature is for another call");
      if (
        typeof client.origin !== "string" ||
        !config.origins.includes(client.origin) ||
        client.crossOrigin === true
      )
        return refuse("the signature comes from another site");
      const auth = Buffer.from(s.authenticatorData, "base64url");
      if (auth.length < 37 || !auth.subarray(0, 32).equals(rpIdHash))
        return refuse("the signature comes from another site");
      const flags = auth[32] ?? 0;
      if ((flags & USER_PRESENT) === 0 || (flags & USER_VERIFIED) === 0)
        return refuse("the security key did not verify its user");
      const signed = Buffer.concat([
        auth,
        createHash("sha256").update(clientData).digest(),
      ]);
      let valid = false;
      try {
        valid = verify(
          credential.key.asymmetricKeyType === "ed25519" ? null : "sha256",
          signed,
          credential.key,
          Buffer.from(s.signature, "base64url"),
        );
      } catch {
        valid = false;
      }
      return valid
        ? { ok: true, subject: credential.subject }
        : refuse("the signature does not verify");
    },
  };
}

/** Reads the enrolment file; throws with the file name when it is unusable. */
export function loadApprovalVerifier(file: string): ApprovalVerifier {
  try {
    return createApprovalVerifier(JSON.parse(readFileSync(file, "utf8")));
  } catch (err) {
    throw new Error(
      `APPROVAL_WEBAUTHN_FILE ${file}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * The gate with signatures required. It sits outermost, so an approval
 * without a valid signature reaches no waiter, whichever route it came in by.
 * Denials need none.
 *
 * Under a quorum rule every approving vote carries its own assertion
 * (ADR 0060 point 6): the vote path verifies each signature over the pending
 * call before admitting the vote, and records the verified subject as the
 * voter — one key cannot vote twice, and an unverified approval never counts.
 */
export function signedApprovalGate(
  gate: ApprovalRegistry,
  verifier: ApprovalVerifier,
): ApprovalRegistry {
  return {
    get enabled() {
      return gate.enabled;
    },
    get globalPatterns() {
      return gate.globalPatterns;
    },
    get serviceDefaultRule() {
      return gate.serviceDefaultRule;
    },
    get timeoutMs() {
      return gate.timeoutMs;
    },
    verifier,
    requires: (toolRef, nodeConfig) => gate.requires(toolRef, nodeConfig),
    request: (req, notify) => gate.request(req, notify),
    async resolve(id: string, decision: ApprovalDecision): Promise<boolean> {
      if (!decision.approved) return gate.resolve(id, decision);
      const pending = (await gate.listPending()).find((p) => p.id === id);
      if (pending === undefined) return false;
      if (decision.signature === undefined) return false;
      const check = verifier.verify(pending, decision.signature);
      return check.ok
        ? gate.resolve(id, { ...decision, by: check.subject })
        : false;
    },
    async submitDecision(
      id: string,
      decision: ApprovalDecision,
    ): Promise<ApprovalDecisionOutcome> {
      if (!decision.approved) return gate.submitDecision(id, decision);
      if (decision.signature === undefined) {
        return {
          status: "rejected",
          httpStatus: 403,
          code: "signature_required",
          message:
            "This deployment requires a signed approval: confirm the action with your security key.",
        };
      }
      const pending = (await gate.listPending()).find((p) => p.id === id);
      if (pending === undefined) return { status: "unknown" };
      const check = verifier.verify(pending, decision.signature);
      if (!check.ok) {
        return {
          status: "rejected",
          httpStatus: 403,
          code: "signature_required",
          message: `The approval signature was refused: ${check.reason}.`,
        };
      }
      // The verified key holder is the voter, whatever the request claimed.
      return gate.submitDecision(id, { ...decision, by: check.subject });
    },
    ...(gate.setProgressListener !== undefined
      ? {
          setProgressListener: (listener: ApprovalProgressListener) =>
            gate.setProgressListener?.(listener),
        }
      : {}),
    listPending: () => gate.listPending(),
    listResolved: () => gate.listResolved(),
    getResolved: (id) => gate.getResolved(id),
  };
}
