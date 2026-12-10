<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 55. Approvals signed with a security key

Date: 2026-12-10

## Status

Accepted (2026-12-10). Experimental, opt-in with `APPROVAL_WEBAUTHN_FILE`.

## Context

The audit log says who approved an action because the Runtime wrote it there. Whoever steals an
operator's session can approve in that operator's name, and an auditor has to believe the Runtime.

## Decision

1. **An approval needs a WebAuthn assertion** over the SHA-256 of the canonical JSON of approval id,
   execution id, tenant, tool and arguments. The Runtime checks signature, origin, relying party,
   user presence and user verification. ES256 and Ed25519 keys are accepted.
2. **The check is in the gate, not in a route.** It wraps the approval gate outermost, so links, chat
   messages, `/v1/approvals/mine` and MCP elicitation cannot approve any more. They can still deny.
3. **The administrator enrols keys in a file.** Self-service enrolment would let a stolen session
   enrol the thief's key. The subject in the file must match the operator signed in.
4. **The assertion is kept** in the audit record of the decision, and the receipt's evidence hash of
   the approval covers it.
5. **A broken file stops the start.**

## Consequences

- Positive: an approval can be attributed to a key its owner held in hand, by anybody with the
  public key.
- Negative: approvals from a chat or an e-mail link no longer work where this is on.
- Limit: a security key shows the site, not the call. Control shows the call next to the button; a
  compromised Control could show another one than it asks the key to sign. The signature is then
  still over the call that ran, so the fraud is provable.
- Limit: the signature counter is not checked, so a cloned key is not noticed.
- Limit: replicas exchange decisions over Redis, as before. Who can write to that Redis can approve.
