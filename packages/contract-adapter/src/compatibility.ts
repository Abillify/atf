// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Service compatibility window (ADR 0066).
 *
 * Two version axes exist and must not be conflated:
 *
 * 1. the **product version** (`0.37.0`) — the release every service is cut at.
 *    The window is a *support* statement: same major and at most two minors
 *    apart; before 1.0.0 only the same minor, because pre-1.0 minors are where
 *    breaking changes actually land. Outside the window is a warning, never a
 *    refusal — the version is a proxy for compatibility, the contract is the fact.
 * 2. the **contract wire version** — the version of a cross-service message.
 *    Same major is compatible (minors are additive, see
 *    `packages/extract-contract/src/version.ts`); a different major is
 *    compatible only when one side names the other's version in an explicit
 *    accept list (`identity-contract` has one). That is the hard boundary.
 *
 * Pure functions over the `{ version, contracts }` report shape every service
 * publishes on its health endpoint (ADR 0066 decision 3). No I/O, no config.
 */

/** One contract wire version as reported by a service. */
export interface ContractWireReport {
    /** Stable contract name, e.g. `"atf-extract"`. */
    readonly name: string;
    /** Wire version this instance speaks, e.g. `"2.5.0"`. */
    readonly version: string;
    /**
     * Consumer-side accept list: additional wire versions this instance
     * tolerates from a peer. Present only where the contract package declares
     * one (ADR 0066 decision 2).
     */
    readonly accepted?: readonly string[];
}

/** The `{ version, contracts }` shape a health endpoint reports. */
export interface ServiceVersionReport {
    /** Product version of the reporting service, e.g. `"0.37.0"`. */
    readonly version: string;
    /** Wire versions of the contracts this instance speaks. */
    readonly contracts: readonly ContractWireReport[];
}

export type ProductWindowStatus = "within" | "outside" | "unknown";
export type ContractCompatibility = "compatible" | "incompatible" | "unknown";

/** Outcome of comparing this instance against one peer report. */
export interface PeerClassification {
    /** Product-version window verdict (`unknown` when either side is unparseable). */
    readonly productWindow: ProductWindowStatus;
    /**
     * Contract verdict: `incompatible` when any shared contract fails the rule,
     * `unknown` when the peer reports none of the contracts this instance
     * speaks (an older build that does not report contracts yet), `compatible`
     * otherwise.
     */
    readonly contracts: ContractCompatibility;
    /** Names of the shared contracts that are incompatible. */
    readonly incompatibleContracts: readonly string[];
    /** Names of the contracts this instance speaks that the peer does not report. */
    readonly unreportedContracts: readonly string[];
}

interface Semver {
    major: number;
    minor: number;
    patch: number;
}

/**
 * Parses the numeric core of a semver string (`1.2.3`, ignoring any
 * prerelease/build suffix). Returns `undefined` for anything that is not a
 * plain `major.minor.patch` core — date-style versions such as the MCP
 * protocol version are deliberately not semver.
 */
export function parseSemver(value: string): Semver | undefined {
    const match =
        /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(
            value,
        );
    if (match === null) return undefined;
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
    };
}

/**
 * The product compatibility window (ADR 0066 decision 1): same major and at
 * most two minors apart; before 1.0.0 only the same minor. `undefined` when
 * either version is not a plain semver (a peer from another release train, or
 * a build that does not report a product version).
 */
export function isWithinProductWindow(
    a: string,
    b: string,
): boolean | undefined {
    const left = parseSemver(a);
    const right = parseSemver(b);
    if (left === undefined || right === undefined) return undefined;
    if (left.major !== right.major) return false;
    if (left.major === 0) return left.minor === right.minor;
    return Math.abs(left.minor - right.minor) <= 2;
}

/**
 * Whether two instances speaking `own` and `peer` of one contract can talk.
 * Same major is compatible; a different major only through an explicit accept
 * list on either side. Non-semver versions (the date-style MCP protocol
 * version) are compatible only on an exact match — fail-closed, because a
 * silently mismatched protocol version corrupts every request.
 */
export function isWireCompatible(
    own: ContractWireReport,
    peer: ContractWireReport,
): boolean {
    if (own.version === peer.version) return true;
    if (own.accepted?.includes(peer.version) === true) return true;
    if (peer.accepted?.includes(own.version) === true) return true;
    const ownVersion = parseSemver(own.version);
    const peerVersion = parseSemver(peer.version);
    if (ownVersion === undefined || peerVersion === undefined) return false;
    return ownVersion.major === peerVersion.major;
}

/**
 * Compares this instance's report against a peer's health report. The result
 * is the input to the Runtime's `peer_versions` posture/readiness check
 * (ADR 0066 decision 4); how it is acted on is the caller's decision.
 */
export function classifyPeer(
    own: ServiceVersionReport,
    peer: ServiceVersionReport,
): PeerClassification {
    const window = isWithinProductWindow(own.version, peer.version);
    const incompatibleContracts: string[] = [];
    const unreportedContracts: string[] = [];
    for (const contract of own.contracts) {
        const peerContract = peer.contracts.find(
            (candidate) => candidate.name === contract.name,
        );
        if (peerContract === undefined) {
            unreportedContracts.push(contract.name);
            continue;
        }
        if (!isWireCompatible(contract, peerContract)) {
            incompatibleContracts.push(contract.name);
        }
    }
    const contracts: ContractCompatibility =
        incompatibleContracts.length > 0
            ? "incompatible"
            : own.contracts.length > 0 &&
                    unreportedContracts.length === own.contracts.length
                ? "unknown"
                : "compatible";
    return {
        productWindow:
            window === undefined ? "unknown" : window ? "within" : "outside",
        contracts,
        incompatibleContracts,
        unreportedContracts,
    };
}
