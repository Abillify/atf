// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Export of a tool-authorization policy as a self-contained Cedar bundle for
 * offline analysis (ADR 0067, WS12-T03): the translated policy sets of
 * `cedar-translate.ts` plus the Cedar schema they are written against, so an
 * external symbolic checker (`tools/cedar-verify`) can reason about them
 * without this runtime.
 *
 * The schema is built as Cedar JSON (the format `checkParseSchema` accepts),
 * validated through the same WASM module the engine uses, and rendered to
 * human-readable Cedar syntax with `schemaToText`. The argument maps
 * (`argsJson`, `argsFloor`, `argsCeil`, `argOrigin`) are declared as closed
 * records over the argument names the policy mentions — Cedar has no map type
 * in the schema language, and a closed record keeps validation sound: a policy
 * that tests an argument the export does not declare fails here instead of
 * being silently skipped by a checker.
 *
 * Every export is validated before it is written: the schema must parse, each
 * policy set must parse, and each set must pass Cedar validation against the
 * schema. An export that does not validate is an error, not a warning — the
 * point of the bundle is that a solver can trust it.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canonicalizeJson } from "@atf/erasure-contract";
import type * as CedarWasm from "@cedar-policy/cedar-wasm/nodejs";
import { createHash } from "node:crypto";
import type { ToolAuthzPolicy } from "../tool-authz.js";
import { translateToolAuthzPolicy, type CedarPolicySets } from "./cedar-translate.js";

/** The document format tag written into `export.json`. */
export const CEDAR_EXPORT_FORMAT = "atf-cedar-export/1";

/** The schema an export that declares no arguments carries (empty records). */
export const CEDAR_ANALYSIS_SCHEMA_ID = "atf-tool-authz";

/** An export the Cedar tooling rejected; the command fails closed. */
export class CedarExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CedarExportError";
  }
}

type Cedar = typeof CedarWasm;

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function setId(prefix: string, set: Record<string, string>): string {
  const digest = createHash("sha256").update(canonicalizeJson(set), "utf8").digest("hex").slice(0, 24);
  return `${prefix}:${digest}`;
}

/** Every argument address the policy mentions, sorted and deduplicated. */
export function collectArgumentNames(policy: ToolAuthzPolicy): string[] {
  const names = new Set<string>();
  for (const rule of policy.rules) {
    for (const arg of Object.keys(rule.constraints ?? {})) names.add(arg);
    for (const argRule of rule.argumentRules ?? []) names.add(argRule.arg);
  }
  return [...names].sort();
}

const stringType = { type: "String" } as const;
const decimalType = { type: "Extension", name: "decimal" } as const;

/**
 * The Cedar JSON schema for the request shape `cedar-engine.ts` builds
 * (principal `User`, action `call`, resource `Tool`, the context fields the
 * translation reads). `argNames` closes the argument maps: each becomes an
 * optional attribute, so a policy over exactly these arguments validates.
 */
export function buildAnalysisSchemaJson(argNames: readonly string[]): unknown {
  const optional = (t: { readonly type: string; readonly name?: string }) => ({
    ...t,
    required: false,
  });
  const argRecord = (t: { readonly type: string; readonly name?: string }) => ({
    type: "Record",
    attributes: Object.fromEntries(argNames.map((a) => [a, optional(t)])),
    additionalAttributes: false,
  });
  return {
    "": {
      entityTypes: { User: {}, Tool: {} },
      actions: {
        call: {
          appliesTo: {
            principalTypes: ["User"],
            resourceTypes: ["Tool"],
            context: {
              type: "Record",
              attributes: {
                tool: stringType,
                clientId: optional(stringType),
                userId: optional(stringType),
                role: optional(stringType),
                argsJson: argRecord(stringType),
                argsFloor: argRecord(decimalType),
                argsCeil: argRecord(decimalType),
                argOrigin: argRecord(stringType),
              },
            },
          },
          memberOf: [],
        },
      },
    },
  };
}

/** One exported policy set: stable id (content hash), policies, file name. */
export interface CedarExportSet {
  /** `decision` | `argument-applies` | `argument-violations`. */
  name: string;
  /** Content-addressed id, same derivation as the engine's preparse ids. */
  id: string;
  file: string;
  /** Policy id → Cedar policy text. */
  policies: Record<string, string>;
}

/** The export document written to `export.json` and read by the checker. */
export interface CedarExportDocument {
  format: typeof CEDAR_EXPORT_FORMAT;
  schemaId: typeof CEDAR_ANALYSIS_SCHEMA_ID;
  cedar: { sdk: string; lang: string };
  /** Argument addresses the schema declares (sorted). */
  arguments: string[];
  /** SHA-256 of the source policy JSON, as `policyHash()` reports. */
  policyHash: string;
  schema: { json: unknown; text: string };
  sets: CedarExportSet[];
}

function errorText(errors: readonly { message: string }[]): string {
  return errors.map((e) => e.message).join("; ");
}

/**
 * Build the export document for a parsed policy: translate, build and render
 * the schema, then validate everything through Cedar. Throws
 * {@link CedarExportError} when any part does not parse or validate.
 */
export function buildCedarExport(policy: ToolAuthzPolicy, cedar: Cedar): CedarExportDocument {
  const sets: CedarPolicySets = translateToolAuthzPolicy(policy);
  const argNames = collectArgumentNames(policy);
  const schemaJson = buildAnalysisSchemaJson(argNames);

  const schemaCheck = cedar.checkParseSchema(schemaJson as never);
  if (schemaCheck.type !== "success") {
    throw new CedarExportError(`analysis schema does not parse: ${errorText(schemaCheck.errors)}`);
  }
  const schemaText = cedar.schemaToText(schemaJson as never);
  if (schemaText.type !== "success") {
    throw new CedarExportError(`analysis schema cannot be rendered: ${errorText(schemaText.errors)}`);
  }

  const exportSets: CedarExportSet[] = [
    { name: "decision", id: setId("decision", sets.decision), file: "decision.cedar", policies: sets.decision },
    {
      name: "argument-applies",
      id: setId("applies", sets.argumentApplies),
      file: "argument-applies.cedar",
      policies: sets.argumentApplies,
    },
    {
      name: "argument-violations",
      id: setId("violations", sets.argumentViolations),
      file: "argument-violations.cedar",
      policies: sets.argumentViolations,
    },
  ];
  for (const set of exportSets) {
    const parsed = cedar.checkParsePolicySet({ staticPolicies: set.policies });
    if (parsed.type !== "success") {
      throw new CedarExportError(`policy set "${set.name}" is not valid Cedar: ${errorText(parsed.errors)}`);
    }
    const validated = cedar.validate({ schema: schemaJson as never, policies: { staticPolicies: set.policies } });
    if (validated.type !== "success") {
      throw new CedarExportError(
        `policy set "${set.name}" does not validate against the analysis schema: ${errorText(validated.errors)}`,
      );
    }
  }

  return {
    format: CEDAR_EXPORT_FORMAT,
    schemaId: CEDAR_ANALYSIS_SCHEMA_ID,
    cedar: { sdk: cedar.getCedarSDKVersion(), lang: cedar.getCedarLangVersion() },
    arguments: argNames,
    policyHash: sha256(canonicalizeJson(policy)),
    schema: { json: schemaJson, text: schemaText.text },
    sets: exportSets,
  };
}

/**
 * Write the export to `dir`: `export.json` (machine-readable, the checker's
 * input), `schema.cedarschema` and one `.cedar` file per policy set. Returns
 * the written file paths.
 */
export function writeCedarExport(dir: string, document: CedarExportDocument): string[] {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const write = (name: string, contents: string): void => {
    const file = path.join(dir, name);
    writeFileSync(file, contents, "utf8");
    written.push(file);
  };
  write("export.json", `${JSON.stringify(document, null, 2)}\n`);
  write("schema.cedarschema", document.schema.text.endsWith("\n") ? document.schema.text : `${document.schema.text}\n`);
  for (const set of document.sets) {
    const text = `${Object.values(set.policies).join("\n\n")}\n`;
    write(set.file, text);
  }
  return written;
}
