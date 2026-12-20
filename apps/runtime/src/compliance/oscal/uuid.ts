// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Stable UUIDs for OSCAL exports (ADR 0078, decision 5).
 *
 * Every `uuid` in a generated OSCAL document is a UUIDv5 derived from a fixed
 * name string under the namespace constant below. Consequences: two exports of
 * the same state are byte-identical apart from timestamps, a diff of two
 * exports shows real changes only, and the value passes OSCAL's
 * `UUIDDatatype` (RFC 4122 v4/v5 only). The namespace constant is part of the
 * export format and must never change after the first release.
 *
 * Implemented with node:crypto only — no dependency (ADR 0078: no new runtime
 * dependency).
 */

import { createHash } from "node:crypto";

/**
 * ATF OSCAL namespace (UUIDv4, generated once on 2026-12-19 and frozen).
 * Changing this value changes every uuid in every export — treat it like an
 * API version.
 */
export const ATF_OSCAL_NAMESPACE = "0a8d7314-b53f-4ee5-a6b5-fca1fb44e6f4";

/**
 * UUIDv5 (RFC 4122, SHA-1 based) of `name` under `namespace`. Deterministic:
 * the same inputs always produce the same uuid.
 */
export function uuidv5(name: string, namespace: string): string {
  const nsBytes = Buffer.from(namespace.replace(/-/g, ""), "hex");
  if (nsBytes.length !== 16) {
    throw new Error("uuidv5: namespace must be a 16-byte UUID");
  }
  const hash = createHash("sha1").update(nsBytes).update(name, "utf8").digest();
  hash[6] = (hash[6] & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8] & 0x3f) | 0x80; // RFC 4122 variant
  const h = hash.subarray(0, 16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** UUIDv5 of a name under the ATF OSCAL namespace. */
export function atfOscalUuid(name: string): string {
  return uuidv5(name, ATF_OSCAL_NAMESPACE);
}
