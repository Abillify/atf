// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Product-version guard.
 *
 * The product version is declared in the root `package.json` and then repeated
 * in places that cannot import it: badge URLs, prose, a Zod default, and two MCP
 * client identities. Nothing kept those in step, so releases 0.1.2 and 0.1.3
 * shipped with Search's OpenAPI document and Gate's server identity still
 * announcing 0.1.1 — CI was green because no check compared them.
 *
 * This is that check. Run without arguments to rewrite every occurrence to the
 * root version, or with `--check` to fail instead of writing (what CI does).
 *
 * Deliberately a string sweep rather than a refactor to import the version:
 * a Zod schema default and a badge URL cannot read `package.json` at the point
 * they are written, and making the runtime identities depend on a JSON import
 * would change what the bundlers have to inline. Keeping the duplication and
 * verifying it is the smaller mechanism.
 *
 * Adding a new occurrence? Put it in OCCURRENCES. A `pattern` must capture the
 * version in group 1 so the rewrite can target it precisely.
 */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const checkOnly = process.argv.includes("--check");

export interface Occurrence {
	/** Repository-relative path. */
	file: string;
	/** Must capture exactly the version string in group 1. Global. */
	pattern: RegExp;
	/** What this occurrence is for, used in failure output. */
	label: string;
	/** Expected number of matches; a drift here means the file was restructured. */
	expected: number;
}

/** Every workspace whose package version tracks the product version. */
const WORKSPACE_MANIFESTS = [
	"package.json",
	"apps/control/package.json",
	"apps/extract/package.json",
	"apps/gate/package.json",
	"apps/runtime/package.json",
	"apps/search/package.json",
	"integration/system/package.json",
];

/** The umbrella Helm chart and all of its subcharts. */
const HELM_CHART_FILES = [
	"deploy/helm/atf/Chart.yaml",
	"deploy/helm/atf/charts/atf-common/Chart.yaml",
	"deploy/helm/atf/charts/runtime/Chart.yaml",
	"deploy/helm/atf/charts/gate/Chart.yaml",
	"deploy/helm/atf/charts/search/Chart.yaml",
	"deploy/helm/atf/charts/extract/Chart.yaml",
	"deploy/helm/atf/charts/control/Chart.yaml",
];

/** Service subcharts that declare a dependency on the atf-common library chart. */
const HELM_SUBCHART_FILES = HELM_CHART_FILES.filter(
	(file) => file !== "deploy/helm/atf/Chart.yaml" && file !== "deploy/helm/atf/charts/atf-common/Chart.yaml",
);

/**
 * Helm version statements that track the product version. Exported for the
 * test, which replays them against a temporary chart tree.
 */
export const HELM_OCCURRENCES: Occurrence[] = [
	...HELM_CHART_FILES.map((file) => ({
		file,
		pattern: /^appVersion: "(\d+\.\d+\.\d+)"$/gm,
		label: "Helm chart appVersion",
		expected: 1,
	})),
	...HELM_CHART_FILES.map((file) => ({
		file,
		pattern: /^version: (\d+\.\d+\.\d+)$/gm,
		label: "Helm chart version",
		expected: 1,
	})),
	{
		file: "deploy/helm/atf/Chart.yaml",
		pattern: /^ {4}version: (\d+\.\d+\.\d+)$/gm,
		label: "Helm umbrella dependency version",
		expected: 6,
	},
	...HELM_SUBCHART_FILES.map((file) => ({
		file,
		pattern: /^ {4}version: (\d+\.\d+\.\d+)$/gm,
		label: "Helm subchart dependency version",
		expected: 1,
	})),
];

/**
 * The `ATF_VERSION` the image-based quickstart (`deploy/examples/compose.images.yaml`)
 * pulls its service images by. Exported for the test, which replays it against
 * a temporary env file.
 */
export const QUICKSTART_ENV_OCCURRENCES: Occurrence[] = [
	{
		file: "deploy/examples/.env.example",
		pattern: /^ATF_VERSION=(\d+\.\d+\.\d+)$/gm,
		label: "Quickstart image version",
		expected: 1,
	},
];

const OCCURRENCES: Occurrence[] = [
	...WORKSPACE_MANIFESTS.map((file) => ({
		file,
		// Every manifest here contains exactly one `"version"` key — its own.
		// Dependency versions are keyed by package name, so they cannot match.
		// The expected-count assertion below fails loudly if that ever changes.
		// No line anchor: several of these manifests are written on one line.
		pattern: /"version"\s*:\s*"(\d+\.\d+\.\d+)"/g,
		label: "package version",
		expected: 1,
	})),
	{
		file: "README.md",
		pattern: /img\.shields\.io\/badge\/release-(\d+\.\d+\.\d+)-orange/g,
		label: "README release badge",
		expected: 1,
	},
	{
		file: "README.md",
		pattern: /alt="Release: (\d+\.\d+\.\d+)"/g,
		label: "README release badge alt text",
		expected: 1,
	},
	{
		file: "README.md",
		pattern: /ATF is at `(\d+\.\d+\.\d+)`/g,
		label: "README project-status line",
		expected: 1,
	},
	{
		file: "SECURITY.md",
		// The supported-versions table names the current release; ADR 0062
		// rewrote the table from "Tagged releases, including `vX.Y.Z`" to a
		// pre-1.0 row that states the latest minor with its full version.
		pattern: /Latest minor \(currently `(\d+\.\d+\.\d+)`\)/g,
		label: "SECURITY.md supported-versions table",
		expected: 1,
	},
	{
		file: "apps/search/src/openapi.ts",
		pattern:
			/title: "Aiperator Trust Fabric Search",\n\t{0,6} *version: "(\d+\.\d+\.\d+)"/g,
		label: "Search OpenAPI document version",
		expected: 1,
	},
	{
		file: "apps/gate/src/config/schema.ts",
		pattern: /version: z\.string\(\)\.default\("(\d+\.\d+\.\d+)"\)/g,
		label: "Gate MCP server identity default",
		expected: 1,
	},
	{
		file: "apps/gate/src/tools/mcp-proxy-tool.ts",
		pattern: /name: "mcpgate-proxy", version: "(\d+\.\d+\.\d+)"/g,
		label: "Gate MCP proxy client identity",
		expected: 1,
	},
	{
		file: "apps/gate/src/config/mcp-import.ts",
		pattern: /name: "mcpgate-import", version: "(\d+\.\d+\.\d+)"/g,
		label: "Gate MCP import client identity",
		expected: 1,
	},
	{
		file: "apps/gate/test/integration/mcp.test.ts",
		// `serverInfo` on the discovery result and again under `_meta`.
		pattern: /name: "mcpgate", version: "(\d+\.\d+\.\d+)"/g,
		label: "Gate MCP serverInfo expectation",
		expected: 2,
	},
	{
		file: "apps/gate/test/integration/mcp.test.ts",
		// The `service` block, which spreads the same identity over two lines.
		pattern: /name: "mcpgate",\n\s+version: "(\d+\.\d+\.\d+)",\n\s+endpoint:/g,
		label: "Gate MCP service-block expectation",
		expected: 1,
	},
	// The image-based quickstart pulls `ghcr.io/abillify/atf-<service>` by tag,
	// so the tag in the example env file is the version the release was cut at.
	// A stale value there is a quickstart that fails with `not found`.
	...QUICKSTART_ENV_OCCURRENCES,
	// Helm charts: the appVersion of the umbrella chart and every
	// subchart tracks the product version, so image tags default to it. The
	// chart `version` itself follows the product version too — helm upgrades
	// key off it — and the dependency constraints that pin the subcharts (in
	// the umbrella chart and the service subcharts onto atf-common) must match
	// it, or `helm lint` refuses the vendored charts.
	...HELM_OCCURRENCES,
];

/**
 * Rewrite (or, with `checkOnly`, verify) every declared occurrence in `dir`
 * to `version`. Exported for the test, which runs it against a temporary
 * tree; the CLI path below is the only caller in production use.
 */
export async function syncOccurrences(
	occurrences: Occurrence[],
	version: string,
	dir: string,
	checkOnly: boolean,
): Promise<{ problems: string[]; rewritten: string[] }> {
	const problems: string[] = [];
	const rewritten: string[] = [];

	// Files are grouped so several occurrences in one file produce one write.
	const byFile = new Map<string, Occurrence[]>();
	for (const occurrence of occurrences) {
		const list = byFile.get(occurrence.file) ?? [];
		list.push(occurrence);
		byFile.set(occurrence.file, list);
	}

	for (const [file, fileOccurrences] of byFile) {
		const path = resolve(dir, file);
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch {
			problems.push(`${file}: cannot read (occurrence list is stale)`);
			continue;
		}
		let updated = text;
		for (const occurrence of fileOccurrences) {
			const pattern = new RegExp(
				occurrence.pattern.source,
				occurrence.pattern.flags.includes("g")
					? occurrence.pattern.flags
					: `${occurrence.pattern.flags}g`,
			);
			const matches = [...updated.matchAll(pattern)];
			if (occurrence.expected > 0 && matches.length !== occurrence.expected) {
				problems.push(
					`${file}: expected ${occurrence.expected} occurrence(s) of ${occurrence.label}, found ${matches.length} — the file changed shape, update scripts/check-product-version.ts`,
				);
				continue;
			}
			// Rewrite back to front: each replacement can change the text length
			// (e.g. 0.9.2 → 0.10.0), which would shift the offsets of later matches.
			for (const match of [...matches].reverse()) {
				const found = match[1];
				if (found === version) continue;
				if (checkOnly) {
					problems.push(
						`${file}: ${occurrence.label} declares ${found}, root package.json declares ${version}`,
					);
				} else {
					// Replace only the captured span, so surrounding text is untouched.
					const start = match.index + match[0].indexOf(found);
					updated = `${updated.slice(0, start)}${version}${updated.slice(start + found.length)}`;
					rewritten.push(`${file}: ${occurrence.label} ${found} → ${version}`);
				}
			}
		}
		if (!checkOnly && updated !== text) await writeFile(path, updated, "utf8");
	}
	return { problems, rewritten };
}

// Contract packages (Requirement 11.5): the package version must cover the
// wire-contract constant the package exports — package major.minor >= wire
// major.minor. These versions are independent of the product version, so they
// are verified against their own source rather than synced to the root
// manifest. The package may run ahead of the wire value (a published package
// SemVer is never lowered, and a package-only change bumps the package without
// changing what goes over the wire), but it must never lag behind it: that
// once let `@atf/extract-contract` ship as 2.2.0 while its records announced
// 2.3.0.
interface ContractCheck {
	/** Workspace directory of the contract package. */
	dir: string;
	/** Source file declaring the wire constant (main entry only). */
	source: string;
	/** Exported constant name holding the semver wire version. */
	constant: string;
}

/** True when `pkg` major.minor is at least `wire` major.minor. */
function coversWire(pkg: string, wire: string): boolean {
	const [pMajor = -1, pMinor = -1] = pkg.split(".").map(Number);
	const [wMajor = 0, wMinor = 0] = wire.split(".").map(Number);
	return pMajor > wMajor || (pMajor === wMajor && pMinor >= wMinor);
}

const CONTRACT_PACKAGES: ContractCheck[] = [
	{
		dir: "packages/extract-contract",
		source: "packages/extract-contract/src/version.ts",
		constant: "EXTRACT_CONTRACT_VERSION",
	},
	{
		dir: "packages/identity-contract",
		source: "packages/identity-contract/src/index.ts",
		constant: "IDENTITY_PRINCIPAL_CONTRACT_VERSION",
	},
	{
		dir: "packages/transaction-contract",
		source: "packages/transaction-contract/src/index.ts",
		constant: "TRANSACTION_CONTRACT_VERSION",
	},
	{
		dir: "packages/evidence-contract",
		source: "packages/evidence-contract/src/index.ts",
		constant: "EVIDENCE_ACTION_CONTRACT_VERSION",
	},
	{
		dir: "packages/erasure-contract",
		source: "packages/erasure-contract/src/erasure.ts",
		constant: "ERASURE_CONTRACT_VERSION",
	},
];

/**
 * Command-line entry point: resolve the product version, sync or verify every
 * declared occurrence, then check the contract packages and the architecture
 * table. Guarded by `import.meta.main` at the bottom of this file so the test
 * can import `syncOccurrences` without running the CLI.
 */
async function main(): Promise<void> {
	const manifest = JSON.parse(
		await readFile(resolve(root, "package.json"), "utf8"),
	) as { version?: string };
	const version = manifest.version;
	if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
		console.error("Root package.json has no usable semantic version");
		process.exit(1);
	}

	const { problems, rewritten } = await syncOccurrences(
		OCCURRENCES,
		version,
		root,
		checkOnly,
	);

	for (const contract of CONTRACT_PACKAGES) {
		const manifestPath = resolve(root, contract.dir, "package.json");
		const sourcePath = resolve(root, contract.source);
		let pkgVersion: string | undefined;
		let wireVersion: string | undefined;
		try {
			pkgVersion = (
				JSON.parse(await readFile(manifestPath, "utf8")) as { version?: string }
			).version;
			const source = await readFile(sourcePath, "utf8");
			wireVersion = new RegExp(
				`export const ${contract.constant}\\s*=\\s*"(\\d+\\.\\d+\\.\\d+)"`,
			).exec(source)?.[1];
		} catch {
			problems.push(
				`${contract.dir}: cannot read manifest or ${contract.source} — contract list is stale`,
			);
			continue;
		}
		if (wireVersion === undefined) {
			problems.push(
				`${contract.source}: no \`export const ${contract.constant} = "<semver>"\` found — update scripts/check-product-version.ts`,
			);
			continue;
		}
		if (pkgVersion !== undefined && coversWire(pkgVersion, wireVersion)) continue;
		if (checkOnly) {
			problems.push(
				`${contract.dir}: package version ${pkgVersion} is below wire constant ${contract.constant} = "${wireVersion}" (package major.minor must be >= wire major.minor)`,
			);
		} else {
			// The manifest lags behind the wire promise: raise it to the wire value
			// (never lowers a version).
			const manifestText = await readFile(manifestPath, "utf8");
			const updated = manifestText.replace(
				/("version"\s*:\s*")(\d+\.\d+\.\d+)(")/,
				`$1${wireVersion}$3`,
			);
			await writeFile(manifestPath, updated, "utf8");
			rewritten.push(
				`${contract.dir}: package version ${pkgVersion} → ${wireVersion} (from ${contract.constant})`,
			);
		}
	}

	// The contract table in ARCHITECTURE.md repeats each package version. Compare
	// the "Package version" column with the manifests so the table cannot drift
	// (the wire column is not checked here; the loop above covers the constants).
	{
		const architecture = await readFile(resolve(root, "ARCHITECTURE.md"), "utf8");
		const rows = [
			...architecture.matchAll(
				/^\|\s*`@atf\/([a-z0-9-]+)`\s*\|\s*(\d+\.\d+\.\d+)\s*\|/gm,
			),
		];
		for (const [, name, listed] of rows) {
			let actual: string | undefined;
			try {
				actual = (
					JSON.parse(
						await readFile(resolve(root, "packages", name ?? "", "package.json"), "utf8"),
					) as { version?: string }
				).version;
			} catch {
				problems.push(`ARCHITECTURE.md lists @atf/${name}, but packages/${name}/package.json cannot be read`);
				continue;
			}
			if (actual !== listed) {
				problems.push(`ARCHITECTURE.md lists @atf/${name} ${listed}, package.json has ${actual}`);
			}
		}
		if (rows.length === 0) {
			problems.push("ARCHITECTURE.md: contract package table not found — update scripts/check-product-version.ts");
		}
	}

	if (problems.length > 0) {
		console.error(
			`Product version is ${version}; ${problems.length} problem(s):\n${problems.map((p) => `  - ${p}`).join("\n")}`,
		);
		if (checkOnly) console.error("\nRun `bun run version:sync` to fix.");
		process.exit(1);
	}

	console.log(
		checkOnly
			? `Product version ${version} verified across ${OCCURRENCES.length} declared occurrences and ${CONTRACT_PACKAGES.length} contract packages.`
			: rewritten.length === 0
				? `Product version ${version} already consistent across ${OCCURRENCES.length} declared occurrences and ${CONTRACT_PACKAGES.length} contract packages.`
				: `Synchronised:\n${rewritten.map((r) => `  - ${r}`).join("\n")}`,
	);
}

if (import.meta.main) await main();
