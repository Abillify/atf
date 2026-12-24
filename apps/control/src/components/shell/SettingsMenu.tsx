"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { useEffect, useRef, useState } from "react";
import { LogOut, Settings2 } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { Button } from "../../lib/ui";
import type { ShellAction } from "./useShellActions";

/** Role, appearance, language and sign-out behind one header button. */
export function SettingsMenu({
  role,
  actions,
  onSignOut,
}: {
  role: string | null | undefined;
  actions: ShellAction[];
  onSignOut: () => void;
}): React.JSX.Element {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: only watches focus leaving the menu, it is no control
    <div
      ref={rootRef}
      className="relative"
      onBlur={(e) => {
        // Tabbing out closes it; a click on plain text inside does not.
        if (e.relatedTarget !== null && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <Button
        ref={triggerRef}
        variant="ghost"
        size="icon"
        aria-label={t("chrome.settings")}
        title={t("chrome.settings")}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <Settings2 className="h-5 w-5" aria-hidden="true" />
      </Button>
      {open && (
        <div className="absolute right-0 top-full z-40 mt-2 w-64 rounded-lg border border-border bg-popover p-1.5 text-popover-foreground shadow-lg">
          {role && (
            <p className="mb-1 border-b border-border px-3 pb-2 pt-1.5 text-xs text-muted-foreground">
              {t("chrome.role", { role })}
            </p>
          )}
          {actions.map(({ id, label, icon: Icon, run }) => (
            <Button key={id} variant="ghost" className="w-full justify-start gap-3 px-3" onClick={run}>
              <Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              {label}
            </Button>
          ))}
          <div className="mt-1 border-t border-border pt-1">
            <Button variant="ghost" className="w-full justify-start gap-3 px-3" onClick={onSignOut}>
              <LogOut className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              {t("chrome.signOut")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
