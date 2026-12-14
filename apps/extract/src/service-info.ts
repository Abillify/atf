// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Service version identity (ADR 0066).
 *
 * The `{ version, contracts }` pair Extract publishes on `GET /health` so a
 * mixed-version deployment can be inspected — and compared by the Runtime's
 * peer check — without a config dump. The product version comes from this
 * service's own `package.json`; the contract list is exactly the set of
 * cross-service wire contracts Extract speaks, taken from the contract
 * packages' own constants. Version identifiers only: the endpoint is
 * unauthenticated (ADR 0066 decision 3).
 *
 * Note the two version axes this module keeps apart (ADR 0066 decision 3):
 * the product version here is the release version (`package.json`), while
 * `whoami`'s `service.version` is the Extract *API* version — a separate
 * axis with its own compatibility promise, deliberately not unified here.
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
import { EXTRACT_CONTRACT_VERSION as EXTRACT_CONTRACT_V1_VERSION } from "@atf/extract-contract/v1";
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
 * The contracts Extract speaks. The extract wire is reported twice: major 2
 * is the contract the service produces, major 1 is the legacy wire it still
 * serves to consumers that have not migrated — the accept list is the
 * consumer-side statement of that tolerance (ADR 0066 decision 2).
 */
export const SERVICE_CONTRACTS: readonly ContractWireReport[] = [
    {
        name: EXTRACT_CONTRACT_NAME,
        version: EXTRACT_CONTRACT_VERSION,
        accepted: [EXTRACT_CONTRACT_V1_VERSION],
    },
    { name: ERASURE_CONTRACT_NAME, version: ERASURE_CONTRACT_VERSION },
];
