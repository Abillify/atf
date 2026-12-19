// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Minimal JSON Schema (draft-07) validator for the keyword subset used by the
 * vendored CycloneDX 1.6 schemas. The repository deliberately has
 * no JSON Schema validation dependency (ajv exists only transitively), so the
 * official-schema test ships this helper instead of adding one.
 *
 * Keyword coverage was derived from a full inventory of the three vendored
 * documents (`apps/runtime/schemas/bom-1.6.schema.json`,
 * `jsf-0.82.schema.json`, `spdx.schema.json`):
 *
 *   $ref (local pointer + cross-document by $id), type (single string),
 *   properties, required, additionalProperties (boolean), items (schema or
 *   tuple) + additionalItems, enum, const, oneOf (exactly one), anyOf, allOf,
 *   if/then, uniqueItems, minimum, maximum, minLength, maxLength, minItems,
 *   maxItems, pattern, format.
 *
 * Formats: `date-time` and `uri` are enforced strictly (the strict `uri` is
 * load-bearing — the JSF `algorithm` oneOf only yields exactly-one match for
 * `"Ed25519"` when a bare token is rejected as a URI); `idn-email`,
 * `iri-reference`, `email` and `uri-reference` are accepted leniently. The
 * latter two appear in the vendored OSCAL schemas (WS-24): OSCAL applies its
 * own `pattern` alongside them (`EmailAddressDatatype` = `^.+@.+$`,
 * `URIReferenceDatatype` = any RFC 3986 §4.1 reference, which the validator's
 * `pattern` keyword already enforces), so the `format` keyword adds no
 * assertion our documents rely on beyond what `pattern` checks.
 *
 * This is intentionally NOT a general-purpose validator: unknown keywords are
 * ignored (draft-07 semantics), `$ref` siblings are ignored, and no
 * vocabulary/annotation machinery exists. It exists so the official CycloneDX
 * schema — not our zod mirror — is the gate in `aibom-official-schema.test.ts`.
 */

export type JsonSchema = Record<string, unknown>;

export interface SchemaIssue {
  /** Instance path, e.g. `$.components[3].hashes[0].alg`. */
  path: string;
  message: string;
}

export interface JsonSchemaValidator {
  /** Validate an instance; returns one issue per violated constraint. */
  validate(instance: unknown): SchemaIssue[];
}

/** Stable stringify (sorted object keys) for deep equality (enum, uniqueItems). */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",")}}`;
}

function jsonTypeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function matchesType(value: unknown, expected: string): boolean {
  const actual = jsonTypeName(value);
  if (expected === "number") return actual === "number" || actual === "integer";
  if (expected === "integer") return actual === "integer";
  return actual === expected;
}

const DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
// Absolute URI (RFC 3986): a scheme followed by ":" — deliberately strict so
// bare tokens like "Ed25519" fail and the JSF algorithm oneOf stays exact.
const URI_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\S*$/;

function checkFormat(value: string, format: string): boolean {
  switch (format) {
    case "date-time":
      return DATE_TIME_RE.test(value) && !Number.isNaN(Date.parse(value));
    case "uri":
      return URI_RE.test(value);
    case "idn-email":
    case "iri-reference":
    case "email":
    case "uri-reference":
      // Lenient by design — see header. CycloneDX applies the first two to
      // fields our AI-BOM either omits or fills with URN/IRI values that pass
      // anyway; OSCAL pairs `email`/`uri-reference` with their own `pattern`,
      // which this validator enforces separately.
      return true;
    default:
      return true; // unknown formats are annotations, not assertions
  }
}

function resolvePointer(doc: JsonSchema, pointer: string): JsonSchema | undefined {
  if (pointer === "" || pointer === "/") return doc;
  if (!pointer.startsWith("/")) return undefined;
  let current: unknown = doc;
  for (const rawSegment of pointer.slice(1).split("/")) {
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) {
      current = current[Number(segment)];
    } else if (current !== null && typeof current === "object") {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
    if (current === undefined) return undefined;
  }
  return current as JsonSchema;
}

/** Resolve a relative reference (e.g. `spdx.schema.json`) against a document base URI. */
function resolveBaseUri(base: string, ref: string): string {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(ref)) return ref; // absolute already
  const cut = base.lastIndexOf("/");
  const dir = cut >= 0 ? base.slice(0, cut + 1) : "";
  return dir + ref;
}

function isSchema(value: unknown): value is JsonSchema {
  // draft-07: booleans are valid schemas; the vendored documents only use objects.
  return value !== null && typeof value === "object";
}

/**
 * Create a validator for `rootSchema`. `library` maps absolute document URIs
 * (the `$id` of each vendored schema) to its content; cross-document `$ref`s
 * are resolved through it.
 */
export function createJsonSchemaValidator(
  rootSchema: JsonSchema,
  library: Record<string, JsonSchema>,
): JsonSchemaValidator {
  const rootId = typeof rootSchema.$id === "string" ? rootSchema.$id : "";
  const docsById: Record<string, JsonSchema> = { ...library };
  if (rootId) docsById[rootId] = rootSchema;

  const issues: SchemaIssue[] = [];

  function fail(path: string, message: string): void {
    issues.push({ path, message });
  }

  function resolveRef(
    ref: string,
    baseUri: string,
  ): { schema: JsonSchema; baseUri: string } | undefined {
    const hashAt = ref.indexOf("#");
    const filePart = hashAt >= 0 ? ref.slice(0, hashAt) : ref;
    const pointer = hashAt >= 0 ? ref.slice(hashAt + 1) : "";
    if (filePart === "") {
      const target = resolvePointer(docsById[baseUri] ?? rootSchema, pointer);
      return target ? { schema: target, baseUri } : undefined;
    }
    const docUri = resolveBaseUri(baseUri, filePart);
    const doc = docsById[docUri];
    if (!doc) return undefined;
    const target = resolvePointer(doc, pointer);
    return target ? { schema: target, baseUri: docUri } : undefined;
  }

  /** Run `schema` against `instance` and report whether any issue was added. */
  function matches(
    schema: unknown,
    instance: unknown,
    path: string,
    baseUri: string,
    collect: SchemaIssue[],
  ): boolean {
    if (!isSchema(schema)) return schema !== false;
    const before = issues.length;
    validate(schema, instance, path, baseUri);
    const ok = issues.length === before;
    for (const issue of issues.splice(before)) collect.push(issue);
    return ok;
  }

  function validate(
    schema: JsonSchema,
    instance: unknown,
    path: string,
    baseUri: string,
  ): void {
    if (typeof schema.$ref === "string") {
      const resolved = resolveRef(schema.$ref, baseUri);
      if (!resolved) {
        fail(path, `unresolvable $ref "${schema.$ref}" (base ${baseUri})`);
        return;
      }
      validate(resolved.schema, instance, path, resolved.baseUri);
      return;
    }

    if (typeof schema.type === "string" && !matchesType(instance, schema.type)) {
      fail(path, `expected type "${schema.type}", got ${jsonTypeName(instance)}`);
      return;
    }

    if (Array.isArray(schema.enum)) {
      const enc = canonical(instance);
      if (!schema.enum.some((v) => canonical(v) === enc)) {
        fail(path, `value not in enum [${schema.enum.map((v) => JSON.stringify(v)).join(", ")}]`);
      }
    }

    if ("const" in schema && canonical(schema.const) !== canonical(instance)) {
      fail(path, `value must equal ${JSON.stringify(schema.const)}`);
    }

    if (typeof schema.format === "string" && typeof instance === "string") {
      if (!checkFormat(instance, schema.format)) {
        fail(path, `string is not a valid "${schema.format}": ${JSON.stringify(instance)}`);
      }
    }

    if (typeof instance === "string") {
      if (typeof schema.minLength === "number" && instance.length < schema.minLength) {
        fail(path, `string shorter than minLength ${schema.minLength}`);
      }
      if (typeof schema.maxLength === "number" && instance.length > schema.maxLength) {
        fail(path, `string longer than maxLength ${schema.maxLength}`);
      }
      if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(instance)) {
        fail(path, `string does not match pattern ${schema.pattern}`);
      }
    }

    if (typeof instance === "number") {
      if (typeof schema.minimum === "number" && instance < schema.minimum) {
        fail(path, `number ${instance} below minimum ${schema.minimum}`);
      }
      if (typeof schema.maximum === "number" && instance > schema.maximum) {
        fail(path, `number ${instance} above maximum ${schema.maximum}`);
      }
    }

    if (Array.isArray(instance)) {
      if (typeof schema.minItems === "number" && instance.length < schema.minItems) {
        fail(path, `array shorter than minItems ${schema.minItems}`);
      }
      if (typeof schema.maxItems === "number" && instance.length > schema.maxItems) {
        fail(path, `array longer than maxItems ${schema.maxItems}`);
      }
      if (schema.uniqueItems === true) {
        const seen = new Set<string>();
        instance.forEach((item, i) => {
          const enc = canonical(item);
          if (seen.has(enc)) fail(`${path}[${i}]`, "duplicate item in uniqueItems array");
          seen.add(enc);
        });
      }
      if (isSchema(schema.items)) {
        instance.forEach((item, i) => {
          validate(schema.items as JsonSchema, item, `${path}[${i}]`, baseUri);
        });
      } else if (Array.isArray(schema.items)) {
        instance.forEach((item, i) => {
          const itemSchema = schema.items as JsonSchema[];
          if (i < itemSchema.length) {
            validate(itemSchema[i], item, `${path}[${i}]`, baseUri);
          } else if (schema.additionalItems === false) {
            fail(`${path}[${i}]`, "additional tuple item not allowed");
          } else if (isSchema(schema.additionalItems)) {
            validate(schema.additionalItems as JsonSchema, item, `${path}[${i}]`, baseUri);
          }
        });
      }
    }

    if (instance !== null && typeof instance === "object" && !Array.isArray(instance)) {
      const obj = instance as Record<string, unknown>;
      const props = (schema.properties ?? {}) as Record<string, unknown>;
      if (Array.isArray(schema.required)) {
        for (const key of schema.required as string[]) {
          if (!(key in obj)) fail(path, `missing required property "${key}"`);
        }
      }
      for (const [key, value] of Object.entries(obj)) {
        if (key in props) {
          validate(props[key] as JsonSchema, value, `${path}.${key}`, baseUri);
        } else if (schema.additionalProperties === false) {
          fail(path, `additional property "${key}" not allowed`);
        } else if (isSchema(schema.additionalProperties)) {
          validate(schema.additionalProperties as JsonSchema, value, `${path}.${key}`, baseUri);
        }
      }
    }

    if (Array.isArray(schema.allOf)) {
      for (const branch of schema.allOf as JsonSchema[]) {
        validate(branch, instance, path, baseUri);
      }
    }

    if (Array.isArray(schema.anyOf)) {
      const collected: SchemaIssue[] = [];
      const ok = (schema.anyOf as JsonSchema[]).some((branch) =>
        matches(branch, instance, path, baseUri, collected),
      );
      if (!ok) fail(path, "value does not match any anyOf branch");
    }

    if (Array.isArray(schema.oneOf)) {
      const branches = schema.oneOf as JsonSchema[];
      let passing = 0;
      const failedBranchIssues: SchemaIssue[][] = [];
      for (const branch of branches) {
        const scratch: SchemaIssue[] = [];
        if (matches(branch, instance, path, baseUri, scratch)) passing += 1;
        else failedBranchIssues.push(scratch);
      }
      if (passing !== 1) {
        fail(path, `value matches ${passing} oneOf branches, expected exactly 1`);
        if (passing === 0) {
          // Surface why each branch failed — otherwise the outer oneOf error
          // hides the real violation (e.g. a bad enum value inside a signer).
          for (const branchIssues of failedBranchIssues) {
            for (const issue of branchIssues) issues.push(issue);
          }
        }
      }
    }

    if (isSchema(schema.if)) {
      const scratch: SchemaIssue[] = [];
      const condOk = matches(schema.if as JsonSchema, instance, path, baseUri, scratch);
      if (condOk && isSchema(schema.then)) {
        validate(schema.then as JsonSchema, instance, path, baseUri);
      }
      if (!condOk && isSchema(schema.else)) {
        validate(schema.else as JsonSchema, instance, path, baseUri);
      }
    }
  }

  return {
    validate(instance: unknown): SchemaIssue[] {
      issues.length = 0;
      validate(rootSchema, instance, "$", rootId);
      return [...issues];
    },
  };
}
