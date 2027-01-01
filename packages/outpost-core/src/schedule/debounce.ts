// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Turns a burst of change notices into one trigger: it fires after a quiet
 * window, and after a maximum wait even if notices keep coming.
 */

export interface DebouncedTriggerOptions {
  trigger: () => void;
  /** Quiet window in ms. */
  debounceMs: number;
  /** Maximum postponement in ms. */
  maxDelayMs: number;
  /** Injected timers (tests). */
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface DebouncedTrigger {
  notify(): void;
  /** Drops a waiting trigger; later notices are ignored. */
  close(): void;
}

export function createDebouncedTrigger(options: DebouncedTriggerOptions): DebouncedTrigger {
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const clear = (): void => {
    if (debounce !== undefined) clearTimer(debounce);
    if (deadline !== undefined) clearTimer(deadline);
    debounce = undefined;
    deadline = undefined;
  };
  const fire = (): void => {
    if (closed) return;
    clear();
    options.trigger();
  };

  return {
    notify() {
      if (closed) return;
      if (debounce !== undefined) clearTimer(debounce);
      debounce = setTimer(fire, options.debounceMs);
      deadline ??= setTimer(fire, options.maxDelayMs);
    },
    close() {
      closed = true;
      clear();
    },
  };
}
