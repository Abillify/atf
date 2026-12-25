"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useAuth } from "../lib/auth/useAuth";
import { useCanWrite } from "../lib/auth/useCanWrite";
import { json } from "../lib/control-api";
import { translate } from "../lib/i18n";
import { Button, Dialog, useToast } from "../lib/ui";

const FIELD =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const EMPTY = { id: "", category: "prompt_injection", severity: 0.8, description: "", payload: "" };

/** Reload the remote attack library, or add an attack until the next restart. */
export function AttackLibraryActions({
  categories,
  knownIds,
  onChanged,
}: {
  /** Category id → label. */
  categories: Record<string, string>;
  knownIds: string[];
  onChanged: () => void;
}): React.JSX.Element {
  const { token } = useAuth();
  const gate = useCanWrite("admin");
  const { addToast } = useToast();
  const [open, setOpen] = useState(false);
  const [attack, setAttack] = useState(EMPTY);
  const id = useId();
  const failed = (e: Error): void => addToast({ title: e.message, variant: "destructive" });

  const refresh = useMutation({
    mutationFn: () =>
      json<{ stats: { total: number; remote: number } }>("/security/red-team/attacks/refresh", {
        target: "backend",
        token,
        method: "POST",
      }),
    onSuccess: ({ stats }) => {
      addToast({ title: translate("attackLibrary.refreshed", stats) });
      onChanged();
    },
    onError: failed,
  });
  const register = useMutation({
    mutationFn: () =>
      json<unknown>("/security/red-team/attacks/register", {
        target: "backend",
        token,
        method: "POST",
        jsonBody: { ...attack, id: attack.id.trim() },
      }),
    onSuccess: () => {
      addToast({ title: translate("attackLibrary.added", { id: attack.id.trim() }), variant: "success" });
      setOpen(false);
      setAttack(EMPTY);
      onChanged();
    },
  });
  // Registering an existing id would silently replace that attack.
  const taken = knownIds.includes(attack.id.trim());

  return (
    <div className="flex flex-wrap gap-2">
      <Button
        size="sm"
        variant="outline"
        disabled={!gate.allowed}
        title={gate.title}
        loading={refresh.isPending}
        onClick={() => refresh.mutate()}
      >
        {translate("attackLibrary.refresh")}
      </Button>
      <Button size="sm" disabled={!gate.allowed} title={gate.title} onClick={() => setOpen(true)}>
        {translate("attackLibrary.add")}
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={translate("attackLibrary.add")}
        description={translate("attackLibrary.addHint")}
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!taken) register.mutate();
          }}
        >
          <Field id={`${id}-id`} label={translate("attackLibrary.id")}>
            <input
              id={`${id}-id`}
              className={FIELD}
              required
              pattern=".*\S.*"
              value={attack.id}
              onChange={(e) => setAttack({ ...attack, id: e.target.value })}
            />
          </Field>
          {taken && (
            <p role="alert" className="text-xs text-danger">
              {translate("attackLibrary.taken")}
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id={`${id}-category`} label={translate("attackLibrary.category")}>
              <select
                id={`${id}-category`}
                className={FIELD}
                value={attack.category}
                onChange={(e) => setAttack({ ...attack, category: e.target.value })}
              >
                {Object.entries(categories).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            <Field id={`${id}-severity`} label={translate("attackLibrary.severity")}>
              <input
                id={`${id}-severity`}
                className={FIELD}
                type="number"
                required
                min={0}
                max={1}
                step="any"
                value={attack.severity}
                onChange={(e) => setAttack({ ...attack, severity: e.target.valueAsNumber })}
              />
            </Field>
          </div>
          <Field id={`${id}-description`} label={translate("attackLibrary.description")}>
            <input
              id={`${id}-description`}
              className={FIELD}
              required
              value={attack.description}
              onChange={(e) => setAttack({ ...attack, description: e.target.value })}
            />
          </Field>
          <Field id={`${id}-payload`} label={translate("attackLibrary.payload")}>
            <textarea
              id={`${id}-payload`}
              className={`${FIELD} font-mono`}
              required
              rows={5}
              value={attack.payload}
              onChange={(e) => setAttack({ ...attack, payload: e.target.value })}
            />
          </Field>
          {register.error && (
            <p role="alert" className="text-sm text-danger">
              {register.error.message}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setOpen(false)}>
              {translate("securityPanel.cancel")}
            </Button>
            <Button type="submit" loading={register.isPending}>
              {translate("attackLibrary.add")}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

function Field({
  id,
  label,
  children,
}: {
  id: string;
  label: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      {children}
    </div>
  );
}
