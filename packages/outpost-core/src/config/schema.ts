// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Configuration schema for the Outpost (requirements 1.1, 1.4, 1.8, 1.9, 1.10).
 *
 * The schema describes the *file* format and deliberately knows no secret
 * fields: tokens, client secrets and cloud credentials live in the
 * CredentialStore under keys like `source:<id>:s3-secret-key`. Unknown
 * keys are stripped rather than rejected, so a stray `apiToken:` in the
 * file cannot smuggle a secret into the config object.
 *
 * Semantic rules that need more than one field — the collection pattern and
 * the HTTPS-only rule for the Extract URL — live in `validate.ts` so every
 * violation can be collected into one `ConfigError[]` instead of the first
 * zod issue hiding the rest.
 */

import { z } from "zod";

/** The collection-name pattern; quoted verbatim in errors. */
export const COLLECTION_PATTERN = "^[a-zA-Z][a-zA-Z0-9_]*$";
const COLLECTION_REGEX = /^[a-zA-Z][a-zA-Z0-9_]*$/;

/**
 * Source IDs become part of every Reference (`outpost:<sourceId>:<hash>`) and
 * of environment-variable names (`OUTPOST_SOURCE_<ID>_…`), so they are limited
 * to characters that keep both unambiguous.
 */
const SOURCE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const sourceCommon = {
  id: z
    .string()
    .regex(
      SOURCE_ID_REGEX,
      "source id must start with a letter or digit and contain only A-Z, a-z, 0-9, '.', '_' or '-' (max 64 characters)",
    ),
  /** Overrides the global target collection for this source. */
  collection: z.string().optional(),
  include: z.array(z.string().min(1)).optional(),
  exclude: z.array(z.string().min(1)).optional(),
  tags: z.array(z.string().min(1)).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  /**
   * Duplicate detection Extract applies to this source: `auto` (default: same
   * file, same text, or a near-identical text of the same document), `exact`
   * (no near-identical match) or `off` (every document is indexed, also when
   * another reference already holds the same content).
   */
  dedup: z.enum(["auto", "exact", "off"]).optional(),
  allowedUsers: z.array(z.string().min(1)).optional(),
  allowedGroups: z.array(z.string().min(1)).optional(),
  /**
   * Per-source access control list sent to Extract on every ingest
   * (`X-Allowed-Users` / `X-Allowed-Groups`). Takes precedence over the
   * flat `allowedUsers`/`allowedGroups` fields; an adapter-supplied
   * `SourceItem.acl` takes precedence over this. Extract intersects the
   * list with the Outpost token's own rights.
   */
  acl: z
    .object({
      users: z.array(z.string().min(1)).optional(),
      groups: z.array(z.string().min(1)).optional(),
    })
    .optional(),
};

/** A token must not travel in clear text, except on this machine. */
function isHttpsOrLocal(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  return protocol === "https:" || (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname));
}

export const sourceConfigSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("local"),
    path: z.string().min(1),
    watch: z.boolean().default(false),
    followSymlinks: z.literal(false).optional(),
    ...sourceCommon,
  }),
  z.object({
    type: z.literal("s3"),
    bucket: z.string().min(1),
    prefix: z.string().optional(),
    region: z.string().optional(),
    endpoint: z.string().optional(),
    forcePathStyle: z.boolean().optional(),
    credentials: z
      .union([z.literal("store"), z.object({ profile: z.string().min(1) }), z.literal("default-chain")])
      .default("store"),
    ...sourceCommon,
  }),
  z.object({
    type: z.literal("gdrive"),
    folderId: z.string().min(1),
    exportFormat: z.enum(["pdf", "docx", "xlsx", "pptx"]).default("pdf"),
    auth: z.enum(["oauth", "service-account"]).default("oauth"),
    deviceFlow: z.boolean().optional(),
    ...sourceCommon,
  }),
  z.object({
    type: z.literal("dropbox"),
    path: z.string().min(1),
    ...sourceCommon,
  }),
  z
    .object({
      type: z.literal("sharepoint"),
      tenantId: z.string().min(1),
      clientId: z.string().min(1),
      /** Path to a file holding the OAuth client secret (never the value). */
      clientSecretFile: z.string().min(1).optional(),
      /** Path to a PEM bundle (private key + certificate) as alternative. */
      certificateFile: z.string().min(1).optional(),
      /** Direct drive address; alternative to siteUrl + library. */
      driveId: z.string().min(1).optional(),
      siteUrl: z.string().min(1).optional(),
      /** Document library name on the site; needs siteUrl. */
      library: z.string().min(1).optional(),
      /** Map native item permissions to the document access list. */
      aclFromPermissions: z.boolean().default(false),
      /** Graph group id → ACL group name; unmapped ids pass through. */
      aclGroupMap: z.record(z.string(), z.string()).optional(),
      ...sourceCommon,
    })
    .refine((s) => (s.clientSecretFile !== undefined) !== (s.certificateFile !== undefined), {
      message:
        "sharepoint source: exactly one of clientSecretFile or certificateFile is required",
    })
    .refine(
      (s) => (s.driveId !== undefined) !== (s.siteUrl !== undefined && s.library !== undefined),
      {
        message: "sharepoint source: driveId OR siteUrl together with library is required",
      },
    ),
  z
    .object({
      type: z.literal("outline"),
      /** Address of the wiki, e.g. `https://wiki.example.com`. */
      url: z.string().min(1),
      /** Path to a file holding the API token (never the value). */
      tokenFile: z.string().min(1),
      /**
       * Carry over the groups of private collections. Off: only collections the
       * whole workspace can read are synced.
       */
      aclFromPermissions: z.boolean().default(true),
      /** Outline group name or id → ACL group name; unmapped groups do not count. */
      aclGroupMap: z.record(z.string(), z.string().min(1)).optional(),
      /** Sync the files linked from pages as documents of their own. */
      attachments: z.boolean().default(true),
      /** Send the pages' images inside the file; Extract stores and describes them. */
      embedImages: z.boolean().default(false),
      /** Let the wiki announce changes; needs `webhooks.publicUrl` and an administrator's token. */
      webhook: z.boolean().default(false),
      ...sourceCommon,
    })
    .refine((s) => isHttpsOrLocal(s.url), {
      message: "outline source: url must be an https address (http only for localhost)",
    })
    .refine(
      (s) => {
        // As the upload reads it: `acl` replaces the flat lists, blanks drop out.
        const acl = s.acl ?? { users: s.allowedUsers, groups: s.allowedGroups };
        return [...(acl.users ?? []), ...(acl.groups ?? [])].some((name) => name.trim() !== "");
      },
      {
        message:
          "outline source: acl (or allowedGroups/allowedUsers) is required; it applies to the collections the whole workspace can read",
      },
    ),
]);

export const outpostConfigSchema = z.object({
  extractUrl: z.string().min(1),
  /** Allow `http://localhost` / `http://127.0.0.1` for development. */
  allowInsecureLocalhost: z.boolean().default(false),
  caCertPath: z.string().min(1).optional(),
  oidc: z
    .object({
      issuer: z.string().min(1),
      clientId: z.string().min(1),
      audience: z.string().min(1).optional(),
      scopes: z.array(z.string().min(1)).default([]),
    })
    .optional(),
  collection: z.string(),
  syncIntervalSec: z.int().min(1).default(900),
  /** On by default. */
  mirrorDelete: z.boolean().default(true),
  deleteThresholdPercent: z.number().min(0).max(100).default(50),
  resumableThresholdBytes: z.int().min(1).default(33_554_432),
  maxConcurrentUploads: z.int().min(1).default(4),
  health: z
    .object({
      bind: z.string().min(1).default("127.0.0.1"),
      port: z.int().min(0).max(65535).default(8787),
    })
    .default({ bind: "127.0.0.1", port: 8787 }),
  /** Receiver for change notices of sources with `webhook: true` (daemon only). */
  webhooks: z
    .object({
      /** Address under which the wiki reaches the receiver, e.g. behind a reverse proxy. */
      publicUrl: z
        .string()
        .refine(isHttpsOrLocal, {
          message: "webhooks.publicUrl must be an https address (http only for localhost)",
        })
        .optional(),
      bind: z.string().min(1).default("127.0.0.1"),
      port: z.int().min(0).max(65535).default(8788),
    })
    .default({ bind: "127.0.0.1", port: 8788 }),
  /** Public OAuth clients per provider — not secrets, may live in the file. */
  cloudOAuth: z
    .object({
      gdrive: z.object({ clientId: z.string().min(1) }).optional(),
      dropbox: z.object({ appKey: z.string().min(1) }).optional(),
    })
    .default({}),
  sources: z.array(sourceConfigSchema).default([]),
});

export type OutpostConfig = z.infer<typeof outpostConfigSchema>;
export type SourceConfig = z.infer<typeof sourceConfigSchema>;

export { COLLECTION_REGEX };
