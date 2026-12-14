// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Fail-closed OpenVEX 0.2.0 document validator.
 *
 * The release pipeline publishes an OpenVEX document (security/vex/,
 * ADR 0062), and a VEX document that is structurally invalid is worse than no
 * VEX document: consumers would silently drop statements and block or — worse —
 * unblock findings on garbage. So every document is validated before it ships.
 *
 * The constraints encoded here are the official OpenVEX 0.2.0 JSON Schema
 * (draft 2020-12) vendored at `security/vex/schema/
 * openvex_json_schema_0.2.0.json`. They are encoded by hand instead of running
 * the schema through a JSON Schema library on purpose: the only schema
 * validator in the dependency tree is `@cfworker/json-schema`, an *optional*
 * peer of the MCP SDK that is not installed, and adding a direct devDependency
 * would change the committed supply-chain inventories for a ~120-keyword
 * subset. `generate-vex.test.ts` reads the vendored schema and asserts this
 * encoding matches it (allowed property lists, required lists, enums,
 * if/then rules), so a schema update fails the test suite instead of drifting
 * silently.
 *
 * Formats are checked the way the spec's consumers use them: `iri`/`uri` must
 * be absolute (a scheme followed by content), `date-time` must be an ISO 8601
 * instant that `Date` can parse. Unknown properties are rejected
 * (`additionalProperties: false` throughout the schema) — a typo'd field would
 * otherwise look like a valid statement with a missing constraint.
 */

/** A single constraint violation; `path` is a JSON-pointer-like location. */
export interface VexIssue {
	path: string;
	message: string;
}

const CONTEXT_VALUE = "https://openvex.dev/ns/v0.2.0";

const STATUSES = [
	"not_affected",
	"affected",
	"fixed",
	"under_investigation",
] as const;

const JUSTIFICATIONS = [
	"component_not_present",
	"vulnerable_code_not_present",
	"vulnerable_code_not_in_execute_path",
	"vulnerable_code_cannot_be_controlled_by_adversary",
	"inline_mitigations_already_exist",
] as const;

/** Top-level document properties allowed by the vendored schema. */
const DOC_PROPS = [
	"@context",
	"@id",
	"author",
	"timestamp",
	"version",
	"statements",
	"tooling",
	"role",
	"last_updated",
] as const;

/** Statement properties allowed by the vendored schema. */
const STATEMENT_PROPS = [
	"@id",
	"vulnerability",
	"products",
	"status",
	"status_notes",
	"justification",
	"impact_statement",
	"action_statement",
	"action_statement_timestamp",
	"supplier",
	"timestamp",
	"last_updated",
	"version",
] as const;

const VULNERABILITY_PROPS = ["@id", "name", "description", "aliases"] as const;
const COMPONENT_PROPS = [
	"@id",
	"identifiers",
	"hashes",
	"subcomponents",
] as const;
const SUBCOMPONENT_PROPS = ["@id", "identifiers", "hashes"] as const;
const IDENTIFIER_PROPS = ["purl", "cpe22", "cpe23"] as const;
const HASH_PROPS = [
	"md5",
	"sha1",
	"sha-256",
	"sha-384",
	"sha-512",
	"sha3-224",
	"sha3-256",
	"sha3-384",
	"sha3-512",
	"blake2b-256",
	"blake2b-512",
	"blake2s-256",
] as const;

const URI_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\S*$/;
const DATE_TIME_RE =
	/^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deterministic serialisation for the schema's `uniqueItems` checks. */
function canonicalKey(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalKey).join(",")}]`;
	if (isPlainObject(value)) {
		return `{${Object.keys(value)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonicalKey(value[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

function checkString(
	issues: VexIssue[],
	path: string,
	value: unknown,
	format?: "iri" | "uri" | "date-time",
): void {
	if (typeof value !== "string") {
		issues.push({ path, message: `must be a string` });
		return;
	}
	if (format === "iri" || format === "uri") {
		if (!URI_RE.test(value)) {
			issues.push({
				path,
				message: `must be an absolute ${format} (scheme required)`,
			});
		}
	} else if (format === "date-time") {
		if (!DATE_TIME_RE.test(value) || Number.isNaN(Date.parse(value))) {
			issues.push({ path, message: `must be an ISO 8601 date-time` });
		}
	}
}

function checkEnum(
	issues: VexIssue[],
	path: string,
	value: unknown,
	allowed: readonly string[],
): void {
	if (typeof value !== "string" || !allowed.includes(value)) {
		issues.push({
			path,
			message: `must be one of: ${allowed.join(", ")}`,
		});
	}
}

/** `additionalProperties: false` — reject anything the schema does not declare. */
function checkKnownProps(
	issues: VexIssue[],
	path: string,
	obj: Record<string, unknown>,
	allowed: readonly string[],
): void {
	for (const key of Object.keys(obj)) {
		if (!allowed.includes(key)) {
			issues.push({
				path: `${path}/${key}`,
				message: `unknown property (additionalProperties: false)`,
			});
		}
	}
}

function checkRequired(
	issues: VexIssue[],
	path: string,
	obj: Record<string, unknown>,
	required: readonly string[],
): void {
	for (const key of required) {
		if (!(key in obj)) {
			issues.push({
				path: `${path}/${key}`,
				message: `required property missing`,
			});
		}
	}
}

function checkUniqueArray(
	issues: VexIssue[],
	path: string,
	value: unknown[],
): void {
	const seen = new Set<string>();
	value.forEach((item, index) => {
		const key = canonicalKey(item);
		if (seen.has(key)) {
			issues.push({
				path: `${path}/${index}`,
				message: `duplicate item (uniqueItems)`,
			});
		}
		seen.add(key);
	});
}

function validateIdentifiers(
	issues: VexIssue[],
	path: string,
	value: unknown,
): void {
	if (!isPlainObject(value)) {
		issues.push({ path, message: `must be an object` });
		return;
	}
	checkKnownProps(issues, path, value, IDENTIFIER_PROPS);
	// anyOf: at least one of purl, cpe22, cpe23.
	if (!["purl", "cpe22", "cpe23"].some((k) => k in value)) {
		issues.push({
			path,
			message: `must define at least one of purl, cpe22, cpe23`,
		});
	}
	for (const key of IDENTIFIER_PROPS) {
		if (key in value) checkString(issues, `${path}/${key}`, value[key]);
	}
}

function validateHashes(
	issues: VexIssue[],
	path: string,
	value: unknown,
): void {
	if (!isPlainObject(value)) {
		issues.push({ path, message: `must be an object` });
		return;
	}
	checkKnownProps(issues, path, value, HASH_PROPS);
	for (const key of HASH_PROPS) {
		if (key in value) checkString(issues, `${path}/${key}`, value[key]);
	}
}

function validateComponent(
	issues: VexIssue[],
	path: string,
	value: unknown,
	subcomponent: boolean,
): void {
	if (!isPlainObject(value)) {
		issues.push({ path, message: `must be an object` });
		return;
	}
	checkKnownProps(
		issues,
		path,
		value,
		subcomponent ? SUBCOMPONENT_PROPS : COMPONENT_PROPS,
	);
	// anyOf: at least one of @id, identifiers.
	if (!("@id" in value) && !("identifiers" in value)) {
		issues.push({
			path,
			message: `must define at least one of @id, identifiers`,
		});
	}
	if ("@id" in value) checkString(issues, `${path}/@id`, value["@id"], "iri");
	if ("identifiers" in value)
		validateIdentifiers(issues, `${path}/identifiers`, value.identifiers);
	if ("hashes" in value) validateHashes(issues, `${path}/hashes`, value.hashes);
	if ("subcomponents" in value) {
		if (!Array.isArray(value.subcomponents)) {
			issues.push({
				path: `${path}/subcomponents`,
				message: `must be an array`,
			});
		} else {
			value.subcomponents.forEach((sub, index) => {
				validateComponent(issues, `${path}/subcomponents/${index}`, sub, true);
			});
			checkUniqueArray(issues, `${path}/subcomponents`, value.subcomponents);
		}
	}
}

function validateVulnerability(
	issues: VexIssue[],
	path: string,
	value: unknown,
): void {
	if (!isPlainObject(value)) {
		issues.push({ path, message: `must be an object` });
		return;
	}
	checkKnownProps(issues, path, value, VULNERABILITY_PROPS);
	checkRequired(issues, path, value, ["name"]);
	if ("name" in value) checkString(issues, `${path}/name`, value.name);
	if ("@id" in value) checkString(issues, `${path}/@id`, value["@id"], "iri");
	if ("description" in value)
		checkString(issues, `${path}/description`, value.description);
	if ("aliases" in value) {
		if (!Array.isArray(value.aliases)) {
			issues.push({ path: `${path}/aliases`, message: `must be an array` });
		} else {
			value.aliases.forEach((alias, index) => {
				checkString(issues, `${path}/aliases/${index}`, alias);
			});
			checkUniqueArray(issues, `${path}/aliases`, value.aliases);
		}
	}
}

function validateStatement(
	issues: VexIssue[],
	path: string,
	value: unknown,
): void {
	if (!isPlainObject(value)) {
		issues.push({ path, message: `must be an object` });
		return;
	}
	checkKnownProps(issues, path, value, STATEMENT_PROPS);
	checkRequired(issues, path, value, ["vulnerability", "status"]);
	if ("vulnerability" in value)
		validateVulnerability(issues, `${path}/vulnerability`, value.vulnerability);
	if ("status" in value)
		checkEnum(issues, `${path}/status`, value.status, STATUSES);
	if ("justification" in value) {
		checkEnum(
			issues,
			`${path}/justification`,
			value.justification,
			JUSTIFICATIONS,
		);
	}
	// if status == not_affected then anyOf justification | impact_statement.
	if (value.status === "not_affected") {
		if (!("justification" in value) && !("impact_statement" in value)) {
			issues.push({
				path,
				message: `not_affected requires justification or impact_statement`,
			});
		}
	}
	// if status == affected then required action_statement.
	if (value.status === "affected" && !("action_statement" in value)) {
		issues.push({
			path: `${path}/action_statement`,
			message: `affected requires action_statement`,
		});
	}
	if ("products" in value) {
		if (!Array.isArray(value.products)) {
			issues.push({ path: `${path}/products`, message: `must be an array` });
		} else {
			value.products.forEach((product, index) => {
				validateComponent(issues, `${path}/products/${index}`, product, false);
			});
			checkUniqueArray(issues, `${path}/products`, value.products);
		}
	}
	for (const key of ["@id"] as const) {
		if (key in value) checkString(issues, `${path}/${key}`, value[key], "iri");
	}
	for (const key of [
		"status_notes",
		"impact_statement",
		"action_statement",
		"supplier",
	] as const) {
		if (key in value) checkString(issues, `${path}/${key}`, value[key]);
	}
	for (const key of [
		"timestamp",
		"last_updated",
		"action_statement_timestamp",
	] as const) {
		if (key in value)
			checkString(issues, `${path}/${key}`, value[key], "date-time");
	}
	if ("version" in value) {
		const v = value.version;
		if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
			issues.push({
				path: `${path}/version`,
				message: `must be an integer >= 1`,
			});
		}
	}
}

/**
 * Validate a parsed value against the OpenVEX 0.2.0 document schema.
 * Returns every violation found (never throws on invalid input); an empty
 * array means the document is valid.
 */
export function validateOpenVexDocument(value: unknown): VexIssue[] {
	const issues: VexIssue[] = [];
	if (!isPlainObject(value)) {
		return [{ path: "", message: `document must be a JSON object` }];
	}
	checkKnownProps(issues, "", value, DOC_PROPS);
	checkRequired(issues, "", value, [
		"@context",
		"@id",
		"author",
		"timestamp",
		"version",
		"statements",
	]);
	if ("@context" in value) {
		checkString(issues, "/@context", value["@context"], "uri");
		if (value["@context"] !== CONTEXT_VALUE) {
			issues.push({
				path: "/@context",
				message: `must be ${CONTEXT_VALUE} for OpenVEX 0.2.0`,
			});
		}
	}
	if ("@id" in value) checkString(issues, "/@id", value["@id"], "iri");
	if ("author" in value) checkString(issues, "/author", value.author);
	if ("timestamp" in value)
		checkString(issues, "/timestamp", value.timestamp, "date-time");
	if ("last_updated" in value) {
		checkString(issues, "/last_updated", value.last_updated, "date-time");
	}
	if ("role" in value) checkString(issues, "/role", value.role);
	if ("tooling" in value) checkString(issues, "/tooling", value.tooling);
	if ("version" in value) {
		const v = value.version;
		if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
			issues.push({ path: "/version", message: `must be an integer >= 1` });
		}
	}
	if ("statements" in value) {
		if (!Array.isArray(value.statements)) {
			issues.push({ path: "/statements", message: `must be an array` });
		} else {
			if (value.statements.length < 1) {
				issues.push({
					path: "/statements",
					message: `must contain at least one statement`,
				});
			}
			value.statements.forEach((statement, index) => {
				validateStatement(issues, `/statements/${index}`, statement);
			});
			checkUniqueArray(issues, "/statements", value.statements);
		}
	}
	return issues;
}

/** Throw with a readable multi-line report when a document is invalid. */
export function assertValidOpenVexDocument(
	value: unknown,
	label: string,
): void {
	const issues = validateOpenVexDocument(value);
	if (issues.length > 0) {
		const detail = issues
			.map((i) => `  ${i.path || "(root)"}: ${i.message}`)
			.join("\n");
		throw new Error(
			`${label} is not a valid OpenVEX 0.2.0 document:\n${detail}`,
		);
	}
}
