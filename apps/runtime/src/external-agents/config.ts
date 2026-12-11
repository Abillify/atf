// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * `EXTERNAL_AGENTS_FILE` (ADR 0049, experimental): the agent profiles a session
 * may be opened with. The file is YAML or JSON; a missing or invalid file fails
 * startup, so a typo cannot quietly drop a limit.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const ProfileSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  description: z.string().max(500).optional(),
  /** MCP tools the agent may call, as `server/tool`. */
  tools: z.array(z.string().regex(/^[^/\s]+\/\S+$/)).max(100).default([]),
  /** Tools that always need a person (`*` wildcards as in APPROVAL_REQUIRE_TOOLS). */
  requiresApproval: z.array(z.string()).default([]),
  /** Scopes the caller's token must carry to open a session. */
  requiredScopes: z.array(z.string()).default([]),
  /**
   * Directory the agent may read and propose changes to. All sessions of the
   * profile share it. Without it the session has no file tools.
   */
  workspace: z.string().refine((p) => path.isAbsolute(p), "workspace must be an absolute path").optional(),
  caps: z
    .strictObject({
      actions: z.number().int().min(1).max(10_000).default(100),
      wallTimeMinutes: z.number().int().min(1).max(24 * 60).default(60),
    })
    .default({ actions: 100, wallTimeMinutes: 60 }),
});

const FileSchema = z.strictObject({
  agents: z
    .array(ProfileSchema)
    .min(1)
    .refine((a) => new Set(a.map((p) => p.id)).size === a.length, "agent ids must be unique"),
});

export type AgentProfile = z.infer<typeof ProfileSchema>;

export function parseAgentProfiles(text: string): AgentProfile[] {
  const result = FileSchema.safeParse(parseYaml(text));
  if (!result.success) {
    throw new Error(
      "EXTERNAL_AGENTS_FILE is invalid: " +
        result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
    );
  }
  return result.data.agents;
}

export function loadAgentProfiles(file: string): AgentProfile[] {
  const profiles = parseAgentProfiles(fs.readFileSync(file, "utf8"));
  for (const p of profiles) {
    if (p.workspace === undefined) continue;
    if (!fs.statSync(p.workspace, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`EXTERNAL_AGENTS_FILE: workspace "${p.workspace}" of "${p.id}" is not a directory`);
    }
    if (fs.realpathSync(p.workspace) === path.parse(p.workspace).root) {
      throw new Error(`EXTERNAL_AGENTS_FILE: workspace of "${p.id}" must not be the file system root`);
    }
  }
  return profiles;
}
