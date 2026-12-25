"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { Plus, X } from "lucide-react";
import type React from "react";
import { useId, useState } from "react";
import { useAddEvalCase } from "../../hooks/useEval";
import { useCanWrite } from "../../lib/auth/useCanWrite";
import { CHECK_KINDS, type CheckKind, assertionText, toAssertion } from "../../lib/eval-checks";
import { translate } from "../../lib/i18n";
import { Button } from "../../lib/ui";
import type { EvalAssertion } from "../../types/eval";
import { LoadError } from "../LoadError";

const FIELD =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const LABEL = "mb-1 block text-xs font-medium text-foreground";

/** What the Runtime accepts per case. */
const MAX_CHECKS = 20;

/**
 * A test case: a question to the flow and what a good run does. That is an
 * expected answer, checks (a tool was called, a limit was kept), or both.
 */
export function EvalCaseForm({
  flowId,
  tenantId = "default",
  initialPrompt = "",
  tools = [],
  onSaved,
}: {
  /** "" while no flow is chosen yet. */
  flowId: string;
  tenantId?: string;
  initialPrompt?: string;
  /** Suggestions for checks on tools. */
  tools?: string[];
  onSaved?: () => void;
}): React.JSX.Element {
  const gate = useCanWrite("operator");
  const id = useId();
  const add = useAddEvalCase();
  const [prompt, setPrompt] = useState(initialPrompt);
  const [expected, setExpected] = useState("");
  const [checks, setChecks] = useState<EvalAssertion[]>([]);
  const [kind, setKind] = useState<CheckKind>("toolCalled");
  const [value, setValue] = useState("");

  const input = CHECK_KINDS.find((k) => k.id === kind)?.input;
  const draft = toAssertion(kind, value);
  // A check that was entered but not added yet is meant to count.
  const all = draft === undefined ? checks : [...checks, draft];
  const incomplete = value.trim() !== "" && draft === undefined;

  const save = (): void =>
    add.mutate(
      {
        flowId,
        tenantId,
        prompt: prompt.trim(),
        ...(expected.trim() !== "" ? { expected: expected.trim() } : {}),
        ...(all.length > 0 ? { assert: all } : {}),
      },
      {
        onSuccess: () => {
          setPrompt("");
          setExpected("");
          setChecks([]);
          setValue("");
          onSaved?.();
        },
      },
    );

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div>
        <label htmlFor={`${id}-prompt`} className={LABEL}>
          {translate("agentEval.prompt")}
        </label>
        <textarea
          id={`${id}-prompt`}
          rows={2}
          required
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          className={FIELD}
        />
      </div>
      <div>
        <label htmlFor={`${id}-expected`} className={LABEL}>
          {translate("agentEval.expected")}
        </label>
        <textarea
          id={`${id}-expected`}
          rows={2}
          value={expected}
          onChange={(e) => setExpected(e.target.value)}
          aria-describedby={`${id}-hint`}
          className={FIELD}
        />
        <p id={`${id}-hint`} className="mt-1 text-xs text-muted-foreground">
          {translate("agentEval.expectedHint")}
        </p>
      </div>
      <fieldset className="min-w-0 space-y-2">
        <legend className={LABEL}>{translate("evalCheck.title")}</legend>
        {checks.length > 0 && (
          <ul className="space-y-1">
            {checks.map((c) => {
              const text = assertionText(c);
              return (
                <li
                  key={text}
                  className="flex items-center justify-between gap-2 rounded-md bg-muted px-3 py-1 text-sm text-foreground"
                >
                  <span className="min-w-0 break-words">{text}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={translate("evalCheck.remove", { check: text })}
                    onClick={() => setChecks(checks.filter((x) => x !== c))}
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        <div className="flex flex-col gap-2 sm:flex-row">
          <select
            aria-label={translate("evalCheck.kind")}
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as CheckKind);
              setValue("");
            }}
            className={`${FIELD} sm:w-56 sm:shrink-0`}
          >
            {CHECK_KINDS.map((k) => (
              <option key={k.id} value={k.id}>
                {translate(k.labelKey)}
              </option>
            ))}
          </select>
          <input
            aria-label={translate("evalCheck.value")}
            aria-invalid={incomplete}
            inputMode={input === "number" ? "decimal" : "text"}
            {...(input === "tool" ? { list: `${id}-tools`, placeholder: translate("evalCheck.toolHint") } : {})}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className={FIELD}
          />
          <datalist id={`${id}-tools`}>
            {tools.map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>
          <Button
            type="button"
            variant="outline"
            disabled={draft === undefined || checks.length >= MAX_CHECKS - 1}
            onClick={() => {
              if (draft === undefined) return;
              const text = assertionText(draft);
              if (!checks.some((c) => assertionText(c) === text)) setChecks([...checks, draft]);
              setValue("");
            }}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {translate("evalCheck.add")}
          </Button>
        </div>
        <p className={`text-xs ${incomplete ? "text-danger" : "text-muted-foreground"}`}>
          {translate(incomplete ? "evalCheck.needsNumber" : "evalCheck.hint")}
        </p>
      </fieldset>
      {add.error && <LoadError action message={add.error.message} />}
      <Button
        type="submit"
        loading={add.isPending}
        disabled={
          !gate.allowed ||
          flowId === "" ||
          prompt.trim() === "" ||
          incomplete ||
          (expected.trim() === "" && all.length === 0)
        }
        title={gate.title}
      >
        {translate("agentEval.saveCase")}
      </Button>
    </form>
  );
}
