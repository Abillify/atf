// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Memory auto-capture runs after the answer, not in front of it: extracting
 * facts is a model call of its own, and a caller must not wait for it. The
 * running captures are tracked here so a graceful shutdown can finish them
 * before the database closes.
 */
const running = new Set<Promise<void>>();

/** Starts `capture` without making the caller wait. Capture is best-effort. */
export function runMemoryCapture(capture: () => Promise<void>): void {
	const task: Promise<void> = capture()
		.catch(() => {
			/* memory capture is best-effort */
		})
		.finally(() => {
			running.delete(task);
		});
	running.add(task);
}

/**
 * Waits until the running captures are done, at most `timeoutMs`. Returns how
 * many were still unfinished.
 */
export async function drainMemoryCaptures(timeoutMs: number): Promise<number> {
	if (running.size === 0) return 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		Promise.all(running),
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, timeoutMs);
		}),
	]);
	clearTimeout(timer);
	return running.size;
}
