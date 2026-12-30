<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->
# Verifiable answers (`@atf/answer-seal`)

Every governed run can end in a signed Decision_Receipt. The answer seal makes that receipt
visible where the answer is read: a small badge next to the answer that the **browser** checks,
without trusting the server that produced it.

What the seal checks:

1. **Signature.** The receipt is a COSE_Sign1 (Ed25519). The seal verifies it against the
   receipt JWKS (`/.well-known/atf-receipt-jwks.json`), using the key the receipt's `kid` names.
2. **Answer text.** When the frontend passes the text it shows, the seal hashes it (SHA-256)
   and compares it with the signed `response_hash`. A match proves this exact text is what the
   recorded run produced; an edited or truncated text shows as a mismatch.
3. **Content.** Sources (collection and passage count), the number and kind of values that were
   pseudonymised before the model, approvals (including those rejected on timeout), tool calls,
   models and the share of supported claims are read from the **signed** payload decoded out of
   the COSE structure, never from the JSON copy next to it.

What it does not prove: a JWKS fetched from the same server shows integrity, not independence,
because an operator could re-sign. Pin the JWKS (pass a trusted copy as `element.jwks`) or check
the key with a witness when that matters. `atf-verify --receipt` runs the same checks offline,
plus the transparency-log inclusion proof.

## In Control

The trace viewer's receipt panel shows the seal after **Verify**: the signature result plus the
signed sources, pseudonymised values and approvals of the receipt.

## In any chat frontend

Build the browser bundle (about 17 KB, no dependencies at runtime) and serve it with your
frontend:

```bash
bun run --filter @atf/answer-seal build   # writes packages/answer-seal/dist/answer-seal.js
```

```html
<script type="module" src="/assets/answer-seal.js"></script>
<atf-answer-seal lang="de"
  receipt-url="https://atf.example.com/v1/receipts/RECEIPT_ID"
  jwks-url="https://atf.example.com/.well-known/atf-receipt-jwks.json"></atf-answer-seal>
```

- The receipt id is the `X-ATF-Receipt` response header of `POST /v1/chat/completions` (and of
  the AG-UI stream). Receipts need `DECISION_RECEIPTS_ENABLED=true` and a receipt signing key.
- `GET /v1/receipts/:id` requires a credential of the receipt's tenant: set `element.token`
  (bearer) or `credentials="include"` for a cookie session. A cross-origin frontend must be in
  the Runtime's `CORS_ORIGINS`.
- Set `element.answerText = "<the text shown>"` and call `element.refresh()` to add the text
  check. The element dispatches an `atf-seal` event with the result.
- The element renders with DOM APIs and an adopted stylesheet only (no inline script, no
  `style` attributes), so it runs under a strict CSP.

For a custom UI, import `verifyAnswerSeal({ receipt, jwks, answerText })` from
`@atf/answer-seal` and render the returned summary yourself.

The seal is **preview** (see [STABILITY.md](STABILITY.md#experimental)).
