// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Converts an existing collection to binary quantization (T8.2): adds and
 * backfills the `bit_vector` column, builds the Hamming HNSW indexes with
 * CREATE INDEX CONCURRENTLY and then switches searches to the two-stage path
 * (Hamming candidates, exact re-scoring with the stored vector).
 *
 *   bun run quantization:binary <collection>
 *
 * Needs pgvector >= 0.7. Reads and writes keep working while it runs; searches
 * stay on the float32 path until the very last step. Restart the other Search
 * instances first, so none of them writes rows without a bit vector, and run it
 * again if it reports leftover rows. Exit code 0 on success (including "already
 * binary"), 1 otherwise.
 */
import { pino } from "pino";
import { createPostgresClient } from "../src/postgres-client.js";

const [collection] = process.argv.slice(2);
if (collection === undefined) {
  process.stderr.write("usage: bun run quantization:binary <collection>\n");
  process.exit(1);
}
const postgresUrl = (process.env["POSTGRES_URL"] ?? "").trim();
if (postgresUrl === "") {
  process.stderr.write("quantization:binary: POSTGRES_URL is required\n");
  process.exit(1);
}

const logger = pino({ level: process.env["LOG_LEVEL"] || "info" });
const client = createPostgresClient({ connectionString: postgresUrl, logger, poolMax: 1 });
try {
  const result = await client.enableBinaryQuantization(collection);
  if (!result.ok) {
    logger.error({ code: result.error.code }, result.error.message);
    process.exitCode = 1;
  } else if (result.result.unchanged) {
    logger.info({ collection }, "Collection already uses binary quantization");
  } else {
    logger.info({ collection, backfilled: result.result.backfilled }, "Binary quantization enabled");
  }
} finally {
  await client.close();
}
