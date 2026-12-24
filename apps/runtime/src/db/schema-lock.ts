// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tables that are created on first use, outside the migrations.
 *
 * `CREATE TABLE IF NOT EXISTS` (and `CREATE EXTENSION`) is not safe against
 * itself in PostgreSQL: two sessions can both see nothing and then collide in
 * the catalog ("pg_type_typname_nsp_index"). Replicas that start together
 * against an empty database do exactly that, so they take turns here.
 */

import type { Database } from "./database.js";

/** Advisory lock key (arbitrary constant), next to the one of the migrator. */
const SCHEMA_LOCK_KEY = 778_201_144;

/** Runs `create` while no other replica creates tables. */
export async function withSchemaLock<T>(
  db: Database,
  create: (db: Database) => Promise<T>,
): Promise<T> {
  const withConnection = db.withConnection?.bind(db) ?? ((cb) => cb(db));
  return withConnection(async (connection) => {
    await connection.query("SELECT pg_advisory_lock($1)", [SCHEMA_LOCK_KEY]);
    try {
      return await create(connection);
    } finally {
      try {
        await connection.query("SELECT pg_advisory_unlock($1)", [SCHEMA_LOCK_KEY]);
      } catch {
        /* the session lock is released on disconnect anyway */
      }
    }
  });
}
