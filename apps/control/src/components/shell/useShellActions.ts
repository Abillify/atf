"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { Languages, Moon, Rows3, StretchVertical, Sun, type LucideIcon } from "lucide-react";
import { LOCALES, useI18n } from "../../lib/i18n";
import { useDensity } from "../../lib/theme/DensityProvider";
import { useTheme } from "../../lib/theme/ThemeProvider";

export interface ShellAction {
  id: string;
  label: string;
  icon: LucideIcon;
  run: () => void;
}

/** Theme, density and language, for the settings menu and the ⌘K palette. */
export function useShellActions(): ShellAction[] {
  const { t, locale, setLocale } = useI18n();
  const theme = useTheme();
  const density = useDensity();
  const dark = theme.colorScheme === "dark";
  const compact = density.density === "compact";
  const nextLocale = LOCALES.find((l) => l !== locale) ?? "en";
  return [
    {
      id: "action:theme",
      label: t(dark ? "chrome.theme.light" : "chrome.theme.dark"),
      icon: dark ? Sun : Moon,
      run: theme.toggle,
    },
    {
      id: "action:density",
      label: t(compact ? "chrome.density.comfortable" : "chrome.density.compact"),
      icon: compact ? StretchVertical : Rows3,
      run: density.toggle,
    },
    {
      id: "action:language",
      label: `${t("chrome.language")} (${nextLocale.toUpperCase()})`,
      icon: Languages,
      run: () => setLocale(nextLocale),
    },
  ];
}
