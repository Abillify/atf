// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type { ApprovalSigning } from "../types/control";

/** A WebAuthn assertion as the Runtime expects it, base64url. */
export interface ApprovalSignature {
  credentialId: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

function decode(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function encode(buffer: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Asks for the security key. Rejects when the user cancels or has none. */
export async function signApproval(signing: ApprovalSigning): Promise<ApprovalSignature> {
  const credential = await navigator.credentials.get({
    publicKey: {
      challenge: decode(signing.challenge),
      rpId: signing.rpId,
      userVerification: "required",
      allowCredentials: signing.credentialIds.map((id) => ({
        type: "public-key" as const,
        id: decode(id),
      })),
    },
  });
  if (credential === null) throw new Error("no credential");
  const key = credential as PublicKeyCredential;
  const response = key.response as AuthenticatorAssertionResponse;
  return {
    credentialId: encode(key.rawId),
    authenticatorData: encode(response.authenticatorData),
    clientDataJSON: encode(response.clientDataJSON),
    signature: encode(response.signature),
  };
}
