// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Public JWKS for Decision_Receipt verification (Req 15.4). Unauthenticated —
 * public key material only, same convention as `transaction-jwks.ts`. When
 * receipts are disabled there is no key to publish, so the router is not
 * mounted at all.
 */

import { Hono } from "hono";
import type { MlDsaPublicJwk } from "../receipts/scitt.js";
import type { ReceiptSigningKey } from "../receipts/signing-key.js";

export function createReceiptJwksRouter(
  signingKey: ReceiptSigningKey,
  pqKey?: { kid: string; jwk: MlDsaPublicJwk },
): Hono {
  const router = new Hono();
  // The second path is where draft-farley-acta-signed-receipts looks for keys.
  router.on("GET", ["/.well-known/atf-receipt-jwks.json", "/.well-known/acta-keys.json"], (ctx) => {
    return ctx.json(
      {
        keys: [
          {
            ...signingKey.jwk,
            kid: signingKey.kid,
            alg: "EdDSA",
            use: "sig",
            ext: true,
          },
          ...(pqKey !== undefined ? [{ ...pqKey.jwk, kid: pqKey.kid, use: "sig" }] : []),
        ],
      },
      200,
      { "Cache-Control": "public, max-age=300" },
    );
  });
  return router;
}
