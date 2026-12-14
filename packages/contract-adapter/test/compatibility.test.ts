// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
    type ContractWireReport,
    classifyPeer,
    isWireCompatible,
    isWithinProductWindow,
    parseSemver,
    type ServiceVersionReport,
} from "../src/index.ts";

function report(
    version: string,
    contracts: readonly ContractWireReport[],
): ServiceVersionReport {
    return { version, contracts };
}

describe("parseSemver", () => {
    test("parses a plain core and ignores prerelease/build suffixes", () => {
        expect(parseSemver("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
        expect(parseSemver("0.37.0-rc.1+build.9")).toEqual({
            major: 0,
            minor: 37,
            patch: 0,
        });
    });

    test("rejects non-semver (date-style protocol versions)", () => {
        expect(parseSemver("2026-07-28")).toBeUndefined();
        expect(parseSemver("v1")).toBeUndefined();
        expect(parseSemver("1.2")).toBeUndefined();
    });
});

describe("isWithinProductWindow (ADR 0066 decision 1)", () => {
    test("same major within two minors is inside the window", () => {
        expect(isWithinProductWindow("1.4.0", "1.2.0")).toBe(true);
        expect(isWithinProductWindow("1.2.0", "1.4.9")).toBe(true);
        expect(isWithinProductWindow("1.3.0", "1.3.7")).toBe(true);
    });

    test("more than two minors apart is outside", () => {
        expect(isWithinProductWindow("1.5.0", "1.2.0")).toBe(false);
    });

    test("a different major is outside", () => {
        expect(isWithinProductWindow("2.0.0", "1.9.0")).toBe(false);
    });

    test("pre-1.0 supports only the same minor", () => {
        expect(isWithinProductWindow("0.37.0", "0.37.2")).toBe(true);
        expect(isWithinProductWindow("0.37.0", "0.35.0")).toBe(false);
        expect(isWithinProductWindow("0.37.0", "0.39.0")).toBe(false);
    });

    test("unparseable versions are unknown, not outside", () => {
        expect(isWithinProductWindow("0.37.0", "nightly")).toBeUndefined();
        expect(isWithinProductWindow("", "0.37.0")).toBeUndefined();
    });
});

describe("isWireCompatible (ADR 0066 decision 2)", () => {
    test("same major is compatible (minors are additive)", () => {
        expect(
            isWireCompatible(
                { name: "atf-extract", version: "2.5.0" },
                { name: "atf-extract", version: "2.1.0" },
            ),
        ).toBe(true);
    });

    test("a different major is incompatible without an accept list", () => {
        expect(
            isWireCompatible(
                { name: "atf-extract", version: "2.5.0" },
                { name: "atf-extract", version: "1.1.0" },
            ),
        ).toBe(false);
    });

    test("an explicit accept list on either side opens the major boundary", () => {
        const own = {
            name: "atf-identity-principal",
            version: "1.1.0",
            accepted: ["1.0.0", "1.1.0"],
        };
        const peer = { name: "atf-identity-principal", version: "1.0.0" };
        expect(isWireCompatible(own, peer)).toBe(true);
        expect(isWireCompatible(peer, own)).toBe(true);
    });

    test("non-semver versions match only exactly (fail-closed)", () => {
        const mcp = { name: "atf-mcp", version: "2026-07-28" };
        expect(isWireCompatible(mcp, mcp)).toBe(true);
        expect(
            isWireCompatible(mcp, { name: "atf-mcp", version: "2025-06-18" }),
        ).toBe(false);
    });
});

describe("classifyPeer (ADR 0066 decision 4)", () => {
    const own = report("0.37.0", [
        { name: "atf-extract", version: "2.5.0" },
        {
            name: "atf-identity-principal",
            version: "1.1.0",
            accepted: ["1.0.0", "1.1.0"],
        },
    ]);

    test("a same-version peer is within the window and compatible", () => {
        const result = classifyPeer(own, own);
        expect(result.productWindow).toBe("within");
        expect(result.contracts).toBe("compatible");
        expect(result.incompatibleContracts).toEqual([]);
        expect(result.unreportedContracts).toEqual([]);
    });

    test("an older product version outside the window still speaks the wire", () => {
        const result = classifyPeer(own, report("0.35.0", own.contracts));
        expect(result.productWindow).toBe("outside");
        expect(result.contracts).toBe("compatible");
    });

    test("a contract major the peer cannot speak is incompatible", () => {
        const result = classifyPeer(own, {
            version: "0.37.0",
            contracts: [
                { name: "atf-extract", version: "1.1.0" },
                { name: "atf-identity-principal", version: "1.1.0" },
            ],
        });
        expect(result.contracts).toBe("incompatible");
        expect(result.incompatibleContracts).toEqual(["atf-extract"]);
    });

    test("an accepted older identity wire stays compatible", () => {
        const result = classifyPeer(own, {
            version: "0.36.0",
            contracts: [
                { name: "atf-extract", version: "2.0.0" },
                { name: "atf-identity-principal", version: "1.0.0" },
            ],
        });
        expect(result.contracts).toBe("compatible");
        expect(result.productWindow).toBe("outside");
    });

    test("a peer that reports no contracts is unknown, never incompatible", () => {
        const result = classifyPeer(own, report("0.35.0", []));
        expect(result.contracts).toBe("unknown");
        expect(result.unreportedContracts).toEqual([
            "atf-extract",
            "atf-identity-principal",
        ]);
    });

    test("a peer without a product version yields an unknown window", () => {
        const result = classifyPeer(own, report("", own.contracts));
        expect(result.productWindow).toBe("unknown");
        expect(result.contracts).toBe("compatible");
    });
});
