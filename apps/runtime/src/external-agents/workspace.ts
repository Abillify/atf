// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The workspace of an external agent (ADR 0049). The agent reads files and
 * proposes changes; it never writes. `prepare` checks a proposal and produces
 * what the reviewer reads, `apply` writes it after the approval. Both check the
 * file hashes the agent worked from, so an approval never overwrites a file
 * that changed while it was pending.
 *
 * Every path is confined to the workspace: relative, no `..`, no `.git`, and no
 * symbolic link anywhere on the way. Text files only.
 */

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_PROPOSAL_BYTES = 512 * 1024;
export const MAX_PROPOSAL_FILES = 50;
const MAX_LISTED = 2000;

/** A refusal the agent may read. */
export class WorkspaceError extends Error {}

export interface FileChange {
  path: string;
  /** New content; null deletes the file. */
  content: string | null;
  /** sha256 of the content the change is based on; null for a new file. */
  base_hash: string | null;
}

export interface AppliedChange {
  path: string;
  before: string | null;
  after: string | null;
}

export interface PreparedChange {
  changes: FileChange[];
  /** Hashes before and after, for the receipt. */
  files: AppliedChange[];
  /** What the reviewer sees: the complete line diff per file. */
  diffs: Array<{ path: string; action: "create" | "change" | "delete"; diff: string }>;
}

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

const isMissing = (err: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((err as { code?: string }).code ?? "");

/** Absolute path of a workspace file, refused unless it stays inside. */
async function resolveInside(root: string, relative: string): Promise<string> {
  const parts = relative.split("/");
  if (
    relative === "" ||
    relative.length > 500 ||
    relative.includes("\\") ||
    [...relative].some((c) => c < " ") ||
    parts.some((p) => p === "" || p === "." || p === ".." || p.toLowerCase() === ".git")
  ) {
    throw new WorkspaceError(`Path "${relative.slice(0, 200)}" is not allowed.`);
  }
  let current = await fs.realpath(root);
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((err: unknown) => {
      if (isMissing(err)) return undefined;
      throw err;
    });
    if (stat?.isSymbolicLink()) throw new WorkspaceError(`"${relative}" is or lies behind a symbolic link.`);
  }
  return current;
}

async function readBytes(file: string, relative: string): Promise<Uint8Array | undefined> {
  const stat = await fs.lstat(file).catch((err: unknown) => {
    if (isMissing(err)) return undefined;
    throw err;
  });
  if (stat === undefined) return undefined;
  if (!stat.isFile()) throw new WorkspaceError(`"${relative}" is not a file.`);
  if (stat.size > MAX_FILE_BYTES) throw new WorkspaceError(`"${relative}" is larger than ${MAX_FILE_BYTES} bytes.`);
  return fs.readFile(file);
}

function decode(bytes: Uint8Array, relative: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new WorkspaceError(`"${relative}" is not a UTF-8 text file.`);
  }
}

export async function listFiles(root: string): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  const queue = [""];
  while (queue.length > 0) {
    const dir = queue.shift() as string;
    const entries = await fs.readdir(path.join(root, dir), { withFileTypes: true });
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const rel = dir === "" ? e.name : `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== ".git" && e.name !== "node_modules") queue.push(rel);
      } else if (e.isFile()) {
        if (files.length >= MAX_LISTED) return { files, truncated: true };
        files.push(rel);
      }
    }
  }
  return { files, truncated: false };
}

export async function readFile(root: string, relative: string): Promise<{ content: string; hash: string }> {
  const bytes = await readBytes(await resolveInside(root, relative), relative);
  if (bytes === undefined) throw new WorkspaceError(`"${relative}" does not exist.`);
  return { content: decode(bytes, relative), hash: sha256(bytes) };
}

/** Complete diff: the lines between the common start and the common end. */
export function lineDiff(before: string, after: string): string {
  if (before === after) return "";
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const removed = a.slice(start, a.length - end);
  const added = b.slice(start, b.length - end);
  return [
    `@@ -${start + 1},${removed.length} +${start + 1},${added.length} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ].join("\n");
}

/** Current text and hash of a file, checked against what the agent saw. */
async function current(root: string, change: FileChange): Promise<{ file: string; text: string | null }> {
  const file = await resolveInside(root, change.path);
  const bytes = await readBytes(file, change.path);
  const hash = bytes === undefined ? null : sha256(bytes);
  if (hash !== change.base_hash) {
    throw new WorkspaceError(
      hash === null
        ? `"${change.path}" does not exist; base_hash must be null.`
        : `"${change.path}" is not the version the change is based on. Read it again.`,
    );
  }
  return { file, text: bytes === undefined ? null : decode(bytes, change.path) };
}

export async function prepareChanges(root: string, changes: FileChange[]): Promise<PreparedChange> {
  if (changes.length === 0 || changes.length > MAX_PROPOSAL_FILES) {
    throw new WorkspaceError(`A proposal names 1 to ${MAX_PROPOSAL_FILES} files.`);
  }
  // Case-insensitive file systems would otherwise let two entries hit one file.
  if (new Set(changes.map((c) => c.path.normalize("NFC").toLowerCase())).size !== changes.length) {
    throw new WorkspaceError("A proposal names each file once.");
  }
  let total = 0;
  const out: PreparedChange = { changes: structuredClone(changes), files: [], diffs: [] };
  for (const change of out.changes) {
    const size = Buffer.byteLength(change.content ?? "");
    total += size;
    if (size > MAX_FILE_BYTES || total > MAX_PROPOSAL_BYTES) throw new WorkspaceError("The proposal is too large.");
    const { text } = await current(root, change);
    if (text === change.content) throw new WorkspaceError(`"${change.path}" would not change.`);
    out.files.push({
      path: change.path,
      before: change.base_hash,
      after: change.content === null ? null : sha256(change.content),
    });
    out.diffs.push({
      path: change.path,
      action: text === null ? "create" : change.content === null ? "delete" : "change",
      diff: lineDiff(text ?? "", change.content ?? ""),
    });
  }
  return out;
}

/**
 * Write an approved proposal. Every file is checked first, then each is replaced
 * atomically; a failure in the middle can leave earlier files written and says so.
 */
export async function applyChanges(root: string, prepared: PreparedChange): Promise<AppliedChange[]> {
  const targets: Array<{ file: string; change: FileChange }> = [];
  for (const change of prepared.changes) targets.push({ file: (await current(root, change)).file, change });
  const done: string[] = [];
  try {
    for (const { file, change } of targets) {
      if (change.content === null) {
        await fs.unlink(file);
      } else {
        await fs.mkdir(path.dirname(file), { recursive: true });
        // Checked again: the directory above may have been created just now.
        await resolveInside(root, change.path);
        const mode = await fs.stat(file).then((s) => s.mode & 0o777, () => 0o644);
        const tmp = `${file}.atf-${randomUUID()}`;
        try {
          await fs.writeFile(tmp, change.content, { flag: "wx", mode });
          await fs.rename(tmp, file);
        } catch (err) {
          await fs.rm(tmp, { force: true });
          throw err;
        }
      }
      done.push(change.path);
    }
  } catch (err) {
    throw new WorkspaceError(
      `Writing failed${done.length > 0 ? ` after ${done.join(", ")}` : ""}` +
        (err instanceof WorkspaceError ? `: ${err.message}` : "."),
    );
  }
  return prepared.files;
}
