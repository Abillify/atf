// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The template-id grammar, in its own leaf module.
 *
 * `template.ts` and `prompt-package.ts` both need it at module top level
 * (inside Zod schemas, which evaluate on import), and `prompt-package.ts`
 * sits behind `normalize.ts` in the import graph of `template.ts`. Keeping
 * the regex here — with no imports of its own — means whichever module is
 * evaluated first always finds it initialised, instead of tripping a
 * temporal-dead-zone error under an entry point that loads `prompt-package.ts`
 * before `template.ts` (WS21-T18, surfaced by `flow-reference:check`).
 */

/** Template ids are lowercase, file-name safe and must not contain `@`. */
export const TEMPLATE_ID_RE = /^[a-z][a-z0-9._-]*$/;
