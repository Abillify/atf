// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the compatibility matrix generator (ADR 0066 decision 5).
 *
 * The pure functions are tested against synthetic service reports —
 * including the fail-closed cases (wire-incompatible mixes, unmapped
 * contracts) — and `generateMatrix()` is tested against the real repository
 * so the committed `docs/COMPATIBILITY.md` can never be generated from data
 * the tests never saw. The CLI contract (`--out`, `--check` staleness) is
 * exercised by spawning the script, because the CI gate depends on the exit
 * code, not on the functions.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    type ContractRow,
    type ServiceEntry,
    collectContractRows,
    generateMatrix,
    pairwiseVerdicts,
    renderMatrix,
} from "./generate-compat-matrix.ts";

const tempDirs: string[] = [];
afterEach(async () => {
    await Promise.all(
        tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
});

const PKG = {
    "atf-extract": "2.5.0",
    "atf-transaction": "1.1.0",
    "atf-identity-principal": "1.2.0",
};

function service(
    name: string,
    version: string,
    contracts: ServiceEntry["contracts"],
): ServiceEntry {
    return { name, version, contracts };
}

describe("collectContractRows", () => {
    test("collapses one row per contract with union of speakers", () => {
        const services = [
            service("runtime", "0.37.0", [
                { name: "atf-transaction", version: "1.0.0" },
                { name: "atf-extract", version: "2.5.0" },
            ]),
            service("search", "0.37.0", [
                { name: "atf-extract", version: "2.5.0" },
            ]),
        ];
        const rows = collectContractRows(services, PKG);
        expect(rows.map((r) => r.name)).toEqual([
            "atf-extract",
            "atf-transaction",
        ]);
        const extract = rows.find((r) => r.name === "atf-extract");
        expect(extract?.spokenBy).toEqual(["runtime", "search"]);
        expect(extract?.version).toBe("2.5.0");
        expect(extract?.packageVersion).toBe("2.5.0");
        expect(extract?.migrating).toBe(false);
    });

    test("marks a migration window and keeps the highest wire version", () => {
        const services = [
            service("extract", "0.37.0", [
                { name: "atf-extract", version: "2.5.0", accepted: ["1.1.0"] },
            ]),
            service("search", "0.36.0", [
                { name: "atf-extract", version: "2.4.1" },
            ]),
        ];
        const rows = collectContractRows(services, PKG);
        const extract = rows.find((r) => r.name === "atf-extract");
        expect(extract?.version).toBe("2.5.0");
        expect(extract?.migrating).toBe(true);
        expect(extract?.accepted).toEqual(["1.1.0"]);
    });

    test("unions accept lists across services, sorted and deduplicated", () => {
        const services = [
            service("runtime", "0.37.0", [
                {
                    name: "atf-identity-principal",
                    version: "1.1.0",
                    accepted: ["1.0.0", "1.1.0"],
                },
            ]),
            service("gate", "0.37.0", [
                {
                    name: "atf-identity-principal",
                    version: "1.1.0",
                    accepted: ["1.0.0"],
                },
            ]),
        ];
        const rows = collectContractRows(services, PKG);
        expect(rows[0]?.accepted).toEqual(["1.0.0", "1.1.0"]);
    });

    test("fails closed on wire-incompatible versions of one contract", () => {
        const services = [
            service("runtime", "0.37.0", [
                { name: "atf-extract", version: "2.5.0" },
            ]),
            service("search", "0.37.0", [
                { name: "atf-extract", version: "1.1.0" },
            ]),
        ];
        expect(() => collectContractRows(services, PKG)).toThrow(
            /incompatible wire versions/,
        );
    });

    test("a different major with an accept list is not a failure", () => {
        const services = [
            service("runtime", "0.37.0", [
                { name: "atf-extract", version: "2.5.0" },
            ]),
            service("search", "0.37.0", [
                { name: "atf-extract", version: "1.1.0", accepted: ["2.5.0"] },
            ]),
        ];
        const rows = collectContractRows(services, PKG);
        expect(rows[0]?.migrating).toBe(true);
    });

    test("fails closed on a contract without a package mapping", () => {
        const services = [
            service("runtime", "0.37.0", [
                { name: "atf-unknown", version: "1.0.0" },
            ]),
        ];
        expect(() => collectContractRows(services, PKG)).toThrow(
            /no package mapping/,
        );
    });
});

describe("pairwiseVerdicts", () => {
    test("compares only shared contracts", () => {
        const services = [
            service("runtime", "0.37.0", [
                { name: "atf-transaction", version: "1.0.0" },
                { name: "atf-extract", version: "2.5.0" },
            ]),
            service("search", "0.37.0", [
                { name: "atf-extract", version: "2.5.0" },
            ]),
        ];
        const pairs = pairwiseVerdicts(services);
        expect(pairs).toHaveLength(1);
        expect(pairs[0]?.shared).toEqual(["atf-extract"]);
        expect(pairs[0]?.incompatible).toEqual([]);
    });

    test("names the incompatible contract in the verdict", () => {
        const services = [
            service("runtime", "0.37.0", [
                { name: "atf-extract", version: "2.5.0" },
            ]),
            service("search", "0.37.0", [
                { name: "atf-extract", version: "3.0.0" },
            ]),
        ];
        const pairs = pairwiseVerdicts(services);
        expect(pairs[0]?.incompatible).toEqual(["atf-extract"]);
    });
});

describe("renderMatrix", () => {
    const services = [
        service("runtime", "0.37.0", [
            { name: "atf-transaction", version: "1.0.0" },
        ]),
        service("search", "0.37.0", [
            { name: "atf-transaction", version: "1.0.0" },
        ]),
    ];
    const rows: ContractRow[] = [
        {
            name: "atf-transaction",
            version: "1.0.0",
            packageVersion: "1.1.0",
            accepted: [],
            spokenBy: ["runtime", "search"],
            migrating: false,
        },
    ];
    const pairs = pairwiseVerdicts(services);

    test("is deterministic for equal inputs", () => {
        expect(renderMatrix(services, rows, pairs)).toBe(
            renderMatrix(services, rows, pairs),
        );
    });

    test("carries the generated-file banner and the ADR rule", () => {
        const doc = renderMatrix(services, rows, pairs);
        expect(doc).toContain("Do not edit manually");
        expect(doc).toContain("compat-reference:check");
        expect(doc).toContain("ADR 0066");
        expect(doc).toContain("at most two minor versions");
    });

    test("renders the migration marker and the incompatible verdict", () => {
        const migratingRow: ContractRow = {
            ...rows[0],
            name: "atf-extract",
            version: "2.5.0",
            packageVersion: "2.5.0",
            migrating: true,
        };
        const doc = renderMatrix(services, [migratingRow], pairs);
        expect(doc).toContain("*(migration)*");
        const badPair = pairwiseVerdicts([
            service("a", "0.37.0", [{ name: "atf-extract", version: "2.0.0" }]),
            service("b", "0.37.0", [{ name: "atf-extract", version: "3.0.0" }]),
        ]);
        const badDoc = renderMatrix(services, rows, badPair);
        expect(badDoc).toContain("**no**");
    });
});

describe("generateMatrix (real repository)", () => {
    test("generates from the live service-info constants", async () => {
        const doc = await generateMatrix();
        expect(doc).toContain("`runtime`");
        expect(doc).toContain("`search`");
        expect(doc).toContain("`extract`");
        expect(doc).toContain("`gate`");
        expect(doc).toContain("`atf-extract`");
        expect(doc).toContain("`atf-mcp`");
        // The product version of every service in this release is identical
        // (version:sync); the matrix must show it, not a placeholder.
        expect(doc).toMatch(/\| `runtime` \| \d+\.\d+\.\d+ \|/);
    });

    test("matches the committed docs/COMPATIBILITY.md byte for byte", async () => {
        const doc = await generateMatrix();
        const committed = await readFile(
            new URL("../docs/COMPATIBILITY.md", import.meta.url),
            "utf8",
        );
        expect(committed).toBe(doc);
    });
});

describe("CLI", () => {
    const script = new URL("./generate-compat-matrix.ts", import.meta.url)
        .pathname;

    test("--out writes and --check passes on a fresh file, fails when stale", async () => {
        const dir = await mkdtemp(join(tmpdir(), "compat-matrix-"));
        tempDirs.push(dir);
        const out = join(dir, "COMPATIBILITY.md");

        const write = await Bun.$`bun run ${script} --out ${out}`.nothrow();
        expect(write.exitCode).toBe(0);
        const written = await readFile(out, "utf8");
        expect(written).toContain("# Service compatibility matrix");

        const check = await Bun.$`bun run ${script} --check --out ${out}`.nothrow();
        expect(check.exitCode).toBe(0);

        await writeFile(out, `${written}\nhand edit\n`, "utf8");
        const stale = await Bun.$`bun run ${script} --check --out ${out}`.nothrow();
        expect(stale.exitCode).toBe(1);
        expect(stale.stderr.toString()).toContain("stale");
    });
});
