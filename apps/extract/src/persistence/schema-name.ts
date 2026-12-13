// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * schema-name.ts
 *
 * The one place the `extract` schema name is spelled. Both `extract-ddl.ts`
 * (which creates the schema) and `tenant-rls.ts` (which builds policy SQL
 * qualified with it) import it from here, so neither depends on the other for
 * the constant. That keeps the DDL → RLS import acyclic: `extract-ddl.ts`
 * imports the policy-statement builders from `tenant-rls.ts`, and a shared
 * top-level `const` on both sides would otherwise risk a TDZ error depending on
 * which module a process loads first.
 */
export const EXTRACT_SCHEMA = "extract";
