// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * ATF YAML control catalog → OSCAL 1.2.3 catalog JSON (WS24-T07, ADR 0078).
 *
 * The builder is pure: it takes the parsed catalog file plus the export
 * timestamp and returns the OSCAL document — no I/O, no clock, so two calls
 * with the same inputs are byte-identical and tests can pin the result.
 * Loading a catalog from disk is the small `loadCatalogFile` helper at the
 * bottom; the export route/CLI (WS24-T12) uses it.
 *
 * Scope (ADR 0078 decision 2 / D-16): this converts ATF-owned catalogs
 * (`compliance/oscal/catalogs/*.yaml`, currently EU AI Act). Frameworks with
 * an official OSCAL catalog (NIST AI RMF, WS24-T05a) are vendored verbatim
 * under `apps/runtime/schemas/oscal/` and pass through untouched — they are
 * never rebuilt from YAML here.
 *
 * Mapping of the YAML fields to OSCAL (all names TokenDatatype-safe):
 * - control id/title/class → OSCAL control; `class: "control"`
 * - `applies`, `posture_checks[]`, `capabilities[]` → control `props`
 *   (`atf-applies`, `atf-posture-check`, `atf-capability`) so downstream
 *   tooling can filter mechanically
 * - `duty` → part `objective` (OSCAL's standard name for what a control asks)
 * - `atf_support` → part `atf-support` (omitted when empty)
 * - `operator_duties` → part `atf-operator-duties`
 * - `evidence[]` → one part `atf-evidence` per item (prose, not links: the
 *   entries are endpoint descriptions, not URIs)
 * - file `description` → metadata `remarks` (OSCAL metadata has no
 *   description field)
 *
 * Every uuid is UUIDv5 under the frozen ATF namespace (`./uuid.ts`), so
 * exports are comparable across runs (ADR 0078 decision 5).
 */

import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

import { atfOscalUuid } from "./uuid.js";

/** OSCAL model version this builder emits; must match the vendored schemas. */
export const OSCAL_VERSION = "1.2.3";

const ControlSchema = z
  .object({
    /** OSCAL TokenDatatype-safe control id, never reused (WS24-T04). */
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    title: z.string().min(1),
    applies: z.enum(["high-risk", "always"]),
    duty: z.string().min(1),
    /** What ATF provides towards the duty; "" = nothing. */
    atf_support: z.string(),
    /** Ids from POSTURE_CHECK_WEIGHTS in compliance/posture.ts. */
    posture_checks: z.array(z.string().min(1)).default([]),
    /** Anchor slugs of headings in docs/CAPABILITIES.md. */
    capabilities: z.array(z.string().min(1)).default([]),
    /** Endpoints or artifacts an auditor can hand to a third party. */
    evidence: z.array(z.string().min(1)).default([]),
    operator_duties: z.string().min(1),
  })
  .strict();

/** The YAML files under compliance/oscal/catalogs/ (WS24-T04 shape). */
export const ControlCatalogFileSchema = z
  .object({
    framework: z.string().min(1),
    title: z.string().min(1),
    version: z.string().min(1),
    source: z.string().min(1),
    description: z.string().min(1),
    controls: z.array(ControlSchema).min(1),
  })
  .strict();

export type ControlCatalogFile = z.infer<typeof ControlCatalogFileSchema>;

/** Minimal structural view of an OSCAL document for downstream builders. */
export interface OscalCatalogDocument {
  catalog: {
    uuid: string;
    metadata: Record<string, unknown>;
    controls: Record<string, unknown>[];
  };
}

interface OscalProp {
  name: string;
  value: string;
}

interface OscalPart {
  name: string;
  prose: string;
}

function buildControl(control: ControlCatalogFile["controls"][number]): Record<
  string,
  unknown
> {
  const props: OscalProp[] = [
    { name: "atf-applies", value: control.applies },
    ...control.posture_checks.map((id) => ({
      name: "atf-posture-check",
      value: id,
    })),
    ...control.capabilities.map((slug) => ({
      name: "atf-capability",
      value: slug,
    })),
  ];
  const parts: OscalPart[] = [{ name: "objective", prose: control.duty }];
  if (control.atf_support.length > 0) {
    parts.push({ name: "atf-support", prose: control.atf_support });
  }
  for (const item of control.evidence) {
    parts.push({ name: "atf-evidence", prose: item });
  }
  parts.push({ name: "atf-operator-duties", prose: control.operator_duties });
  return {
    id: control.id,
    class: "control",
    title: control.title,
    props,
    parts,
  };
}

/**
 * Convert a parsed ATF catalog file to an OSCAL 1.2.3 catalog document.
 *
 * `lastModified` must be an ISO 8601 timestamp with a timezone (OSCAL
 * `DateTimeWithTimezoneDatatype`); it is a parameter, not `new Date()`, so
 * the builder stays pure and exports are reproducible.
 */
export function buildOscalCatalog(
  file: ControlCatalogFile,
  lastModified: string,
): OscalCatalogDocument {
  return {
    catalog: {
      uuid: atfOscalUuid(`atf:catalog:${file.framework}`),
      metadata: {
        title: file.title,
        "last-modified": lastModified,
        version: file.version,
        "oscal-version": OSCAL_VERSION,
        remarks: file.description,
      },
      controls: file.controls.map(buildControl),
    },
  };
}

/**
 * Read and validate a catalog YAML file from disk. Kept separate from the
 * builder so the conversion itself stays I/O-free; the export route/CLI
 * (WS24-T12) calls this, tests call it once against the shipped catalogs.
 */
export function loadCatalogFile(path: string | URL): ControlCatalogFile {
  const raw = parse(readFileSync(path, "utf8"));
  return ControlCatalogFileSchema.parse(raw);
}
