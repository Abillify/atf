// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Service version identity (ADR 0066).
 *
 * The `{ version, contracts }` pair this service publishes on `GET /health`
 * so a mixed-version deployment can be inspected — and compared by the
 * Runtime's peer check — without a config dump. The product version comes
 * from this service's own `package.json` (it cannot drift from the release it
 * was cut at); the contract list is exactly the set of cross-service wire
 * contracts this service speaks, taken from the contract packages' own
 * constants. Version identifiers only: the endpoint is unauthenticated, so
 * nothing beyond identifiers belongs here (ADR 0066 decision 3).
 *
 * Pure constants — no I/O, no config. `scripts/generate-compat-matrix.ts`
 * imports this module to generate `docs/COMPATIBILITY.md`, so the matrix and
 * the live health report can never disagree.
 */

import {
    ERASURE_CONTRACT_NAME,
    ERASURE_CONTRACT_VERSION,
} from "@atf/erasure-contract";
import {
    EVIDENCE_ACTION_CONTRACT_NAME,
    EVIDENCE_ACTION_CONTRACT_VERSION,
} from "@atf/evidence-contract";
import {
    IDENTITY_PRINCIPAL_CONTRACT_NAME,
    IDENTITY_PRINCIPAL_CONTRACT_VERSION,
    SUPPORTED_IDENTITY_PRINCIPAL_CONTRACT_VERSIONS,
} from "@atf/identity-contract";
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
 * The contracts the Runtime speaks. `accepted` appears only for
 * `identity-contract`, whose package declares
 * `SUPPORTED_IDENTITY_PRINCIPAL_CONTRACT_VERSIONS` (ADR 0066 decision 2).
 */
export const SERVICE_CONTRACTS: readonly ContractWireReport[] = [
    {
        name: TRANSACTION_CONTRACT_NAME,
        version: TRANSACTION_CONTRACT_VERSION,
    },
    {
        name: EVIDENCE_ACTION_CONTRACT_NAME,
        version: EVIDENCE_ACTION_CONTRACT_VERSION,
    },
    {
        name: IDENTITY_PRINCIPAL_CONTRACT_NAME,
        version: IDENTITY_PRINCIPAL_CONTRACT_VERSION,
        accepted: SUPPORTED_IDENTITY_PRINCIPAL_CONTRACT_VERSIONS,
    },
    { name: ERASURE_CONTRACT_NAME, version: ERASURE_CONTRACT_VERSION },
    { name: MCP_2026_CONTRACT_NAME, version: MCP_2026_PROTOCOL_VERSION },
];
