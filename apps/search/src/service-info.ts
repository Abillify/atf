// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Service version identity (ADR 0066).
 *
 * The `{ version, contracts }` pair Search publishes on `GET /health` so a
 * mixed-version deployment can be inspected — and compared by the Runtime's
 * peer check — without a config dump. The product version comes from this
 * service's own `package.json`; the contract list is exactly the set of
 * cross-service wire contracts Search speaks, taken from the contract
 * packages' own constants. Version identifiers only: the endpoint is
 * unauthenticated (ADR 0066 decision 3).
 *
 * Pure constants — no I/O, no config. `scripts/generate-compat-matrix.ts`
 * imports this module to generate `docs/COMPATIBILITY.md`.
 */

import {
    ERASURE_CONTRACT_NAME,
    ERASURE_CONTRACT_VERSION,
} from "@atf/erasure-contract";
import {
    EXTRACT_CONTRACT_NAME,
    EXTRACT_CONTRACT_VERSION,
} from "@atf/extract-contract";
import {
    MCP_2026_CONTRACT_NAME,
    MCP_2026_PROTOCOL_VERSION,
} from "@atf/mcp-2026";
import {
    TRANSACTION_CONTRACT_NAME,
    TRANSACTION_CONTRACT_VERSION,
} from "@atf/transaction-contract";
import { version } from "../package.json";

/**
 * One contract wire version as reported on the health endpoint. The shape is
 * the wire contract from ADR 0066 decision 3 — declared locally (and matched
 * structurally by `@atf/contract-adapter`) so the service does not depend on
 * the adapter package just for a type.
 */
export interface ContractWireReport {
    readonly name: string;
    readonly version: string;
    /** Consumer-side accept list — only where the package declares one. */
    readonly accepted?: readonly string[];
}

/** Product version of this release (`package.json`, synced by version:sync). */
export const SERVICE_VERSION: string = version;

/**
 * The contracts Search speaks. Search consumes the v2 extract wire only — it
 * declares no accept list, so an extract peer still on major 1 is
 * incompatible for Search even though Extract itself still serves v1.
 */
export const SERVICE_CONTRACTS: readonly ContractWireReport[] = [
    { name: TRANSACTION_CONTRACT_NAME, version: TRANSACTION_CONTRACT_VERSION },
    { name: EXTRACT_CONTRACT_NAME, version: EXTRACT_CONTRACT_VERSION },
    { name: ERASURE_CONTRACT_NAME, version: ERASURE_CONTRACT_VERSION },
    { name: MCP_2026_CONTRACT_NAME, version: MCP_2026_PROTOCOL_VERSION },
];
