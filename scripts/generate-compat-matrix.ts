// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Service compatibility matrix generator (ADR 0066 decision 5).
 *
 *   bun run scripts/generate-compat-matrix.ts [--check] [--out FILE]
 *
 * A hand-written compatibility table is wrong within one release, so the
 * matrix is generated from the same constants that decide compatibility at
 * runtime: each service's `service-info.ts` (the exact `{ version, contracts
 * }` pair its health endpoint reports) and the contract packages' own
 * `package.json` versions. The compatibility verdicts reuse
 * `@atf/contract-adapter`'s pure functions, so the document and the Runtime's
 * peer check can never disagree about what "compatible" means.
 *
 * Fail-closed: a contract reported at two versions that are not wire
 * compatible (no shared major, no accept list) is a real deployment hazard
 * hiding in the source tree, so generation refuses instead of rendering a
 * table that would present it as supported.
 *
 * The output is deterministic — no timestamps, stable ordering — which is
 * what lets `--check` diff it in CI (`compat-reference:check`).
 */

import { readFile, writeFile } from "node:fs/promises";
import {
    type ContractWireReport,
    isWireCompatible,
    parseSemver,
} from "../packages/contract-adapter/src/compatibility.ts";
import {
    SERVICE_CONTRACTS as EXTRACT_CONTRACTS,
    SERVICE_VERSION as EXTRACT_VERSION,
} from "../apps/extract/src/service-info.ts";
import {
    SERVICE_CONTRACTS as GATE_CONTRACTS,
    SERVICE_VERSION as GATE_VERSION,
} from "../apps/gate/src/service-info.ts";
import {
    SERVICE_CONTRACTS as RUNTIME_CONTRACTS,
    SERVICE_VERSION as RUNTIME_VERSION,
} from "../apps/runtime/src/service-info.ts";
import {
    SERVICE_CONTRACTS as SEARCH_CONTRACTS,
    SERVICE_VERSION as SEARCH_VERSION,
} from "../apps/search/src/service-info.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

/** One service as the matrix sees it: the health report it would emit. */
export interface ServiceEntry {
    /** Stable service name, matching the `apps/<name>` directory. */
    readonly name: string;
    /** Product version from the service's own `package.json`. */
    readonly version: string;
    /** Contracts this service speaks, as reported on `/health`. */
    readonly contracts: readonly ContractWireReport[];
}

/** The services cut at the product version, in documentation order. */
export const PRODUCT_TRAIN_SERVICES: readonly ServiceEntry[] = [
    {
        name: "runtime",
        version: RUNTIME_VERSION,
        contracts: RUNTIME_CONTRACTS,
    },
    { name: "search", version: SEARCH_VERSION, contracts: SEARCH_CONTRACTS },
    {
        name: "extract",
        version: EXTRACT_VERSION,
        contracts: EXTRACT_CONTRACTS,
    },
    { name: "gate", version: GATE_VERSION, contracts: GATE_CONTRACTS },
];

/**
 * Contract name -> owning package directory. The matrix shows the package
 * version next to the wire version so a reader can find the source of truth;
 * a reported contract without a mapping is a generator bug or a contract
 * package that was renamed without updating this table, and both must fail
 * loudly rather than render a row with a blank version.
 */
export const CONTRACT_PACKAGES: Readonly<Record<string, string>> = {
    "atf-transaction": "packages/transaction-contract",
    "atf-evidence-action": "packages/evidence-contract",
    "atf-identity-principal": "packages/identity-contract",
    "atf-erasure": "packages/erasure-contract",
    "atf-extract": "packages/extract-contract",
    "atf-mcp": "packages/mcp-2026",
};

/** One row of the contract table: the union view over all reporting services. */
export interface ContractRow {
    readonly name: string;
    /** Highest wire version any service reports (the current wire version). */
    readonly version: string;
    /** Version of the owning contract package (`package.json`). */
    readonly packageVersion: string;
    /** Union of the consumer-side accept lists, sorted, empty when none. */
    readonly accepted: readonly string[];
    /** Services reporting this contract, in `PRODUCT_TRAIN_SERVICES` order. */
    readonly spokenBy: readonly string[];
    /**
     * True when services report more than one wire version for this contract
     * (a migration window). The versions are wire compatible — an
     * incompatible mix is refused before a row is ever built.
     */
    readonly migrating: boolean;
}

/**
 * Collapse the per-service contract reports into one row per contract name.
 * Throws when two services report wire-incompatible versions of the same
 * contract: that is a broken deployment encoded in the source tree, and a
 * matrix that rendered it as supported would be worse than no matrix.
 */
export function collectContractRows(
    services: readonly ServiceEntry[],
    packageVersions: Readonly<Record<string, string>>,
): ContractRow[] {
    const names = [
        ...new Set(services.flatMap((s) => s.contracts.map((c) => c.name))),
    ].sort();
    const rows: ContractRow[] = [];
    for (const name of names) {
        const reports: Array<{ service: string; contract: ContractWireReport }> =
            [];
        for (const service of services) {
            for (const contract of service.contracts) {
                if (contract.name === name) {
                    reports.push({ service: service.name, contract });
                }
            }
        }
        // Fail closed on an incompatible mix of reported versions.
        for (let i = 0; i < reports.length; i++) {
            for (let j = i + 1; j < reports.length; j++) {
                const a = reports[i];
                const b = reports[j];
                if (!isWireCompatible(a.contract, b.contract)) {
                    throw new Error(
                        `contract "${name}" is reported at incompatible wire ` +
                            `versions: ${a.service}=${a.contract.version}, ` +
                            `${b.service}=${b.contract.version}. Same major or ` +
                            `an explicit accept list is required (ADR 0066).`,
                    );
                }
            }
        }
        const packageVersion = packageVersions[name];
        if (packageVersion === undefined) {
            throw new Error(
                `contract "${name}" has no package mapping in ` +
                    `CONTRACT_PACKAGES — add it or fix the contract name.`,
            );
        }
        const versions = [...new Set(reports.map((r) => r.contract.version))];
        const highest = versions.reduce((best, candidate) => {
            const a = parseSemver(best);
            const b = parseSemver(candidate);
            // Non-semver (date-style MCP protocol versions) never outrank a
            // semver value and compare equal among themselves.
            if (a === undefined || b === undefined) return best;
            if (
                b.major > a.major ||
                (b.major === a.major && b.minor > a.minor) ||
                (b.major === a.major && b.minor === a.minor && b.patch > a.patch)
            ) {
                return candidate;
            }
            return best;
        }, versions[0]);
        const accepted = [
            ...new Set(reports.flatMap((r) => r.contract.accepted ?? [])),
        ].sort();
        rows.push({
            name,
            version: highest,
            packageVersion,
            accepted,
            spokenBy: reports.map((r) => r.service),
            migrating: versions.length > 1,
        });
    }
    return rows;
}

/** Verdict for one service pair: shared contracts and their compatibility. */
export interface PairVerdict {
    readonly a: string;
    readonly b: string;
    /** Shared contract names, sorted. */
    readonly shared: readonly string[];
    /** Shared contracts that are not wire compatible, sorted. */
    readonly incompatible: readonly string[];
}

/** Compare every service pair over the contracts they share. */
export function pairwiseVerdicts(
    services: readonly ServiceEntry[],
): PairVerdict[] {
    const out: PairVerdict[] = [];
    for (let i = 0; i < services.length; i++) {
        for (let j = i + 1; j < services.length; j++) {
            const a = services[i];
            const b = services[j];
            const shared: string[] = [];
            const incompatible: string[] = [];
            for (const contract of a.contracts) {
                const peer = b.contracts.find((c) => c.name === contract.name);
                if (peer === undefined) continue;
                shared.push(contract.name);
                if (!isWireCompatible(contract, peer)) {
                    incompatible.push(contract.name);
                }
            }
            out.push({
                a: a.name,
                b: b.name,
                shared: shared.sort(),
                incompatible: incompatible.sort(),
            });
        }
    }
    return out;
}

function formatAccepted(accepted: readonly string[]): string {
    return accepted.length === 0 ? "—" : accepted.join(", ");
}

/**
 * Render `docs/COMPATIBILITY.md`. Pure over the given data; deterministic for
 * equal inputs (no clock, no filesystem, stable ordering).
 */
export function renderMatrix(
    services: readonly ServiceEntry[],
    rows: readonly ContractRow[],
    pairs: readonly PairVerdict[],
): string {
    const lines: string[] = [];
    lines.push("# Service compatibility matrix");
    lines.push("");
    lines.push(
        "Generated by `bun run compat-reference` from the services' own",
    );
    lines.push(
        "health-report constants (`apps/*/src/service-info.ts`) and the contract",
    );
    lines.push(
        "packages' `package.json` versions; the verdicts use the same",
    );
    lines.push(
        "`@atf/contract-adapter` functions the Runtime's peer check uses.",
    );
    lines.push(
        "Do not edit manually — `bun run compat-reference:check` fails when this",
    );
    lines.push("file is stale. Rule: ADR 0066 (service compatibility window).");
    lines.push("");
    lines.push("## Product compatibility window");
    lines.push("");
    lines.push(
        "Two services of the same release train are supported while they share",
    );
    lines.push(
        "a major version and differ by **at most two minor versions**. Before",
    );
    lines.push(
        "1.0.0 the window is narrower: only the **same minor** is supported,",
    );
    lines.push(
        "because pre-1.0 minors are where breaking changes land.",
    );
    lines.push("");
    lines.push(
        "The window is a support statement, not a runtime error: a peer outside",
    );
    lines.push(
        "it produces a warning and the posture check `peer_versions`, never a",
    );
    lines.push(
        "refused request. The **hard boundary is the contract wire version**:",
    );
    lines.push(
        "same major is compatible (minors are additive); a different major only",
    );
    lines.push(
        "when one side names the other's version in an explicit accept list.",
    );
    lines.push(
        "A contract-major mismatch flips the Runtime's readiness to `not_ready`.",
    );
    lines.push("");
    lines.push("## Services in this release");
    lines.push("");
    lines.push("| Service | Version | Contracts spoken |");
    lines.push("| --- | --- | --- |");
    for (const service of services) {
        const contracts = service.contracts
            .map((c) => `\`${c.name}\``)
            .join(", ");
        lines.push(
            `| \`${service.name}\` | ${service.version} | ${contracts} |`,
        );
    }
    lines.push("");
    lines.push(
        "`apps/control` ships on the same product version but has no peer to",
    );
    lines.push(
        "check and no health endpoint of its own, so it is not part of the",
    );
    lines.push("matrix (ADR 0066, open question).");
    lines.push("");
    lines.push("## Contract wire versions");
    lines.push("");
    lines.push(
        "| Contract | Wire version | Package version | Accepted (consumer-side) | Spoken by |",
    );
    lines.push("| --- | --- | --- | --- | --- |");
    for (const row of rows) {
        const version = row.migrating
            ? `\`${row.version}\` *(migration)*`
            : `\`${row.version}\``;
        lines.push(
            `| \`${row.name}\` | ${version} | ${row.packageVersion} | ${formatAccepted(row.accepted)} | ${row.spokenBy.join(", ")} |`,
        );
    }
    lines.push("");
    lines.push(
        "`Accepted` is the consumer-side tolerance a service declares for peer",
    );
    lines.push(
        "versions it can still read; it is the exception mechanism of ADR 0066",
    );
    lines.push(
        "decision 2 and only exists where the contract package declares one.",
    );
    lines.push("");
    lines.push("## Pairwise compatibility");
    lines.push("");
    lines.push(
        "Every pair of services and the contracts they share. A pair is",
    );
    lines.push(
        "compatible when every shared contract is wire compatible.",
    );
    lines.push("");
    lines.push("| Pair | Shared contracts | Compatible |");
    lines.push("| --- | --- | --- |");
    for (const pair of pairs) {
        const shared =
            pair.shared.length === 0
                ? "—"
                : pair.shared.map((n) => `\`${n}\``).join(", ");
        const verdict =
            pair.shared.length === 0
                ? "n/a (no shared contract)"
                : pair.incompatible.length === 0
                  ? "yes"
                  : `**no** — ${pair.incompatible.map((n) => `\`${n}\``).join(", ")}`;
        lines.push(`| \`${pair.a}\` ↔ \`${pair.b}\` | ${shared} | ${verdict} |`);
    }
    lines.push("");
    lines.push("## Independent release trains");
    lines.push("");
    lines.push(
        "`apps/outpost`, `packages/outpost-core` and `apps/outpost-desktop`",
    );
    lines.push(
        "version on their own train and are never cut at the product version.",
    );
    lines.push(
        "The minor window does not apply to them; the contract boundary above",
    );
    lines.push("is the whole rule (ADR 0066 decision 7).");
    lines.push("");
    return lines.join("\n");
}

/** Read the `package.json` version of every mapped contract package. */
export async function readPackageVersions(
    names: readonly string[],
): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const name of names) {
        const dir = CONTRACT_PACKAGES[name];
        if (dir === undefined) {
            throw new Error(
                `contract "${name}" has no package mapping in CONTRACT_PACKAGES`,
            );
        }
        const raw: unknown = JSON.parse(
            await readFile(`${ROOT}/${dir}/package.json`, "utf8"),
        );
        const version =
            typeof raw === "object" &&
            raw !== null &&
            "version" in raw &&
            typeof raw.version === "string"
                ? raw.version
                : undefined;
        if (version === undefined) {
            throw new Error(`${dir}/package.json has no string "version"`);
        }
        out[name] = version;
    }
    return out;
}

/** Build the full matrix document from the repository's own sources. */
export async function generateMatrix(): Promise<string> {
    const services = PRODUCT_TRAIN_SERVICES;
    const names = [
        ...new Set(services.flatMap((s) => s.contracts.map((c) => c.name))),
    ].sort();
    const packageVersions = await readPackageVersions(names);
    const rows = collectContractRows(services, packageVersions);
    return renderMatrix(services, rows, pairwiseVerdicts(services));
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const check = args.includes("--check");
    const outIndex = args.indexOf("--out");
    const outPath =
        outIndex >= 0 && args[outIndex + 1] !== undefined
            ? args[outIndex + 1]
            : `${ROOT}/docs/COMPATIBILITY.md`;
    const rendered = await generateMatrix();
    if (!check) {
        await writeFile(outPath, rendered, "utf8");
        process.stdout.write(`wrote ${outPath}\n`);
        return;
    }
    let existing: string | undefined;
    try {
        existing = await readFile(outPath, "utf8");
    } catch {
        existing = undefined;
    }
    if (existing === rendered) {
        process.stdout.write("compat matrix is current\n");
        return;
    }
    process.stderr.write(
        `compat matrix is stale (${outPath}). Run: bun run compat-reference\n`,
    );
    process.exitCode = 1;
}

if (import.meta.main) {
    await main();
}
