"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { useCanWrite } from "../lib/auth/useCanWrite";
import { useMemo, useState } from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
} from "recharts";
import {
  Button,
  Table,
  TableHead,
  TableBody,
  TableRow,
  TableHeaderCell,
  TableCell,
  useConfirm,
} from "../lib/ui";
import { useLimits } from "../hooks/useLimits";
import { useUsageSeries, useUsageModels } from "../hooks/useUsageSeries";
import type {
  LimitConsumption,
  LimitPeriod,
  LimitScopeType,
  TokenLimitInput,
  UsageBucket,
} from "../types/limits";
import { translate, formatNumber, formatDateTime } from "../lib/i18n";
import { useChartPalette } from "../lib/theme/palette";
import { LoadError } from "./LoadError";

export interface LimitsPanelProps {
  enabled: boolean;
  token?: string;
}

type RangePreset = "24h" | "7d" | "30d" | "custom";

const PRESET_MS: Record<Exclude<RangePreset, "custom">, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

/** Date → value for a <input type="datetime-local">. */
function toLocalInput(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function scopeLabel(l: {
  scopeType: LimitScopeType;
  scopeId: string | null;
}): string {
  if (l.scopeType === "global") return "Global";
  return `${l.scopeType === "user" ? "User" : "Flow"}: ${l.scopeId ?? "—"}`;
}

function periodLabel(p: LimitPeriod): string {
  return p === "day" ? "per day" : p === "week" ? "per week" : "per month";
}

function barColor(fraction: number): string {
  if (fraction >= 1) return "bg-danger-solid";
  if (fraction >= 0.8) return "bg-warning-solid";
  return "bg-success-solid";
}

/**
 * "Limits" dashboard tab: configure token limits (period × scope × model),
 * see each limit's consumption for its period, and explore a free-range
 * token/cost time-series.
 */
export function LimitsPanel({
  enabled,
  token,
}: LimitsPanelProps): React.JSX.Element {
  const { confirm: confirmDialog } = useConfirm();
  const chart = useChartPalette();
  const { models } = useUsageModels(enabled, token);
  const {
    limits,
    error: limitsError,
    saveLimit,
    updateLimit,
    deleteLimit,
  } = useLimits({ enabled, ...(token !== undefined ? { token } : {}) });

  // ---- Time-series controls --------------------------------------------
  const [preset, setPreset] = useState<RangePreset>("7d");
  const [bucket, setBucket] = useState<UsageBucket>("day");
  const [customFrom, setCustomFrom] = useState(() =>
    toLocalInput(new Date(Date.now() - PRESET_MS["7d"])),
  );
  const [customTo, setCustomTo] = useState(() => toLocalInput(new Date()));
  const [seriesScope, setSeriesScope] = useState<LimitScopeType>("global");
  const [seriesScopeId, setSeriesScopeId] = useState("");
  const [seriesModel, setSeriesModel] = useState("");

  const { fromIso, toIso } = useMemo(() => {
    if (preset === "custom") {
      return {
        fromIso: new Date(customFrom).toISOString(),
        toIso: new Date(customTo).toISOString(),
      };
    }
    const now = Date.now();
    return {
      fromIso: new Date(now - PRESET_MS[preset]).toISOString(),
      toIso: new Date(now).toISOString(),
    };
  }, [preset, customFrom, customTo]);

  const { series, error: seriesError } = useUsageSeries({
    fromIso,
    toIso,
    bucket,
    scopeType: seriesScope,
    ...(seriesScopeId !== "" ? { scopeId: seriesScopeId } : {}),
    ...(seriesModel !== "" ? { model: seriesModel } : {}),
    enabled,
    ...(token !== undefined ? { token } : {}),
  });

  const chartData = useMemo(
    () =>
      series.map((p) => ({
        ts: p.bucket,
        label: formatDateTime(p.bucket, {
          month: "short",
          day: "numeric",
          ...(bucket === "hour" ? { hour: "2-digit" } : {}),
        }),
        prompt: p.promptTokens,
        completion: p.completionTokens,
        total: p.totalTokens,
      })),
    [series, bucket],
  );

  return (
    <div className="flex flex-col gap-4">
      {/* Usage time-series */}
      <section className="rounded-lg border border-border bg-card p-4 shadow-sm">
        <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
          <h2 className="text-sm font-semibold text-foreground">
            {translate("limitsPanel.tokenUsageOverTime")}
          </h2>
          <div className="flex flex-wrap items-end gap-2 text-xs">
            {/* Range presets */}
            <div className="flex overflow-hidden rounded border border-border">
              {(["24h", "7d", "30d", "custom"] as RangePreset[]).map((p) => (
                <button type="button"
                  key={p}
                  onClick={() => setPreset(p)}
                  className={`px-2 py-1 ${
                    preset === p
                      ? "bg-accent text-accent-foreground"
                      : "bg-card text-muted-foreground hover:bg-muted"
                  }`}
                >
                  {p === "custom" ? translate("limitsPanel.custom") : p}
                </button>
              ))}
            </div>
            {preset === "custom" && (
              <>
                <label className="flex flex-col text-muted-foreground">
                  {translate("limitsPanel.from")}
                  <input
                    type="datetime-local"
                    value={customFrom}
                    onChange={(e) => setCustomFrom(e.target.value)}
                    className="rounded border border-border px-1 py-0.5"
                  />
                </label>
                <label className="flex flex-col text-muted-foreground">
                  {translate("limitsPanel.to")}
                  <input
                    type="datetime-local"
                    value={customTo}
                    onChange={(e) => setCustomTo(e.target.value)}
                    className="rounded border border-border px-1 py-0.5"
                  />
                </label>
              </>
            )}
            {/* Bucket */}
            <label className="flex flex-col text-muted-foreground">
              {translate("limitsPanel.bucket")}
              <select
                value={bucket}
                onChange={(e) => setBucket(e.target.value as UsageBucket)}
                className="rounded border border-border px-1 py-0.5"
              >
                <option value="hour">{translate("limitsPanel.hourly")}</option>
                <option value="day">{translate("limitsPanel.daily")}</option>
                <option value="week">{translate("limitsPanel.weekly")}</option>
              </select>
            </label>
            {/* Scope filter */}
            <label className="flex flex-col text-muted-foreground">
              {translate("limitsPanel.scope")}
              <select
                value={seriesScope}
                onChange={(e) => {
                  setSeriesScope(e.target.value as LimitScopeType);
                  setSeriesScopeId("");
                }}
                className="rounded border border-border px-1 py-0.5"
              >
                <option value="global">{translate("limitsPanel.all")}</option>
                <option value="user">{translate("limitsPanel.user")}</option>
                <option value="flow">{translate("limitsPanel.flow")}</option>
              </select>
            </label>
            {seriesScope !== "global" && (
              <label className="flex flex-col text-muted-foreground">
                {seriesScope === "user" ? translate("limitsPanel.userId") : translate("limitsPanel.flowId")}
                <input
                  value={seriesScopeId}
                  onChange={(e) => setSeriesScopeId(e.target.value)}
                  placeholder={translate("limitsPanel.all2")}
                  className="rounded border border-border px-1 py-0.5"
                />
              </label>
            )}
            {/* Model filter */}
            <label className="flex flex-col text-muted-foreground">
              {translate("limitsPanel.model")}
              <select
                value={seriesModel}
                onChange={(e) => setSeriesModel(e.target.value)}
                className="rounded border border-border px-1 py-0.5"
              >
                <option value="">{translate("limitsPanel.allModels")}</option>
                {models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>

        {seriesError !== null ? (
          <LoadError message={seriesError} />
        ) : chartData.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {translate("limitsPanel.noUsageRecordedInThis")}
          </p>
        ) : (
          <ResponsiveContainer width="100%" height={260}>
            <LineChart data={chartData} margin={{ left: 8, right: 16, top: 8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={chart.grid} />
              <XAxis dataKey="label" tick={{ fontSize: 10 }} minTickGap={24} />
              <YAxis tick={{ fontSize: 10 }} width={56} />
              <Tooltip
                formatter={(v) => formatNumber(Number(v ?? 0))}
                labelStyle={{ fontSize: 12 }}
              />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              <Line
                type="monotone"
                dataKey="total"
                name="Total tokens"
                stroke={chart.c1}
                strokeWidth={2}
                dot={false}
              />
              <Line
                type="monotone"
                dataKey="prompt"
                name="Prompt"
                stroke={chart.c3}
                strokeWidth={1}
                dot={false}
              />
              <Line
                type="monotone"
                dataKey="completion"
                name="Completion"
                stroke={chart.c2}
                strokeWidth={1}
                dot={false}
              />
            </LineChart>
          </ResponsiveContainer>
        )}
      </section>

      {/* Configured limits + consumption */}
      <section className="rounded-lg border border-border bg-card p-4 shadow-sm">
        <h2 className="mb-2 text-sm font-semibold text-foreground">
          {translate("limitsPanel.configuredLimitsConsumption")}
        </h2>
        <p className="mb-2 text-xs text-muted-foreground">
          {translate("limitsPanel.enforcedAtRequestAdmissionA")}
        </p>
        {limitsError !== null && (
          <LoadError message={limitsError} />
        )}
        {limitsError !== null && limits.length === 0 ? null : limits.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted-foreground">
            {translate("limitsPanel.noLimitsConfiguredYetAdd")}
          </p>
        ) : (
          <Table>
            <TableHead>
              <TableRow className="uppercase tracking-wide">
                <TableHeaderCell>{translate("limitsPanel.scope")}</TableHeaderCell>
                <TableHeaderCell>{translate("limitsPanel.model")}</TableHeaderCell>
                <TableHeaderCell>{translate("limitsPanel.period")}</TableHeaderCell>
                <TableHeaderCell className="text-right">
                  {translate("limitsPanel.usedLimit")}
                </TableHeaderCell>
                <TableHeaderCell className="pl-3">{translate("limitsPanel.consumption")}</TableHeaderCell>
                <TableHeaderCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {limits.map((l) => (
                <LimitRow
                  key={l.id}
                  limit={l}
                  onDelete={async () => {
                    const ok = await confirmDialog({
                      title: translate("limitsPanel.deleteTokenLimit"),
                      message: translate("limitsPanel.theLimitStopsApplyingImmediately"),
                      confirmLabel: translate("limitsPanel.delete"),
                      destructive: true,
                    });
                    if (ok) await deleteLimit(l.id);
                  }}
                  onEdit={(input) => void updateLimit(l.id, input)}
                />
              ))}
            </TableBody>
          </Table>
        )}

        <AddLimitForm models={models} onSave={saveLimit} />
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Limit row (consumption + inline edit of the token value)
// ---------------------------------------------------------------------------

function LimitRow({
  limit,
  onDelete,
  onEdit,
}: {
  limit: LimitConsumption;
  onDelete: () => void;
  onEdit: (input: TokenLimitInput) => void;
}): React.JSX.Element {
  const writeGate = useCanWrite("operator");
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(String(limit.limitTokens));

  const pct = Math.min(100, Math.round(limit.usedFraction * 100));
  const over = limit.usedFraction >= 1;

  return (
    <TableRow className="align-middle">
      <TableCell className="text-xs text-foreground">
        {scopeLabel(limit)}
      </TableCell>
      <TableCell className="text-xs text-muted-foreground">
        {limit.model ?? <span className="text-muted-foreground">all</span>}
      </TableCell>
      <TableCell className="text-xs text-muted-foreground">
        {periodLabel(limit.period)}
      </TableCell>
      <TableCell className="text-right tabular-nums text-xs">
        {editing ? (
          <span className="flex items-center justify-end gap-1">
            {formatNumber(limit.used.totalTokens)} /
            <input
              type="number"
              min={1}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className="w-24 rounded border border-border px-1 py-0.5 text-right"
            />
          </span>
        ) : (
          <>
            {formatNumber(limit.used.totalTokens)} /{" "}
            {formatNumber(limit.limitTokens)}
          </>
        )}
      </TableCell>
      <TableCell className="pl-3">
        <div className="flex items-center gap-2">
          <div className="h-2 w-full overflow-hidden rounded bg-muted">
            <div
              className={`h-full ${barColor(limit.usedFraction)}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <span
            className={`w-10 text-right text-[10px] tabular-nums ${over ? "font-semibold text-danger" : "text-muted-foreground"}`}
          >
            {pct}%
          </span>
        </div>
      </TableCell>
      <TableCell className="pl-2 text-right whitespace-nowrap">
        {editing ? (
          <>
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                const n = Number(value);
                if (Number.isFinite(n) && n > 0) {
                  onEdit({
                    scopeType: limit.scopeType,
                    scopeId: limit.scopeId,
                    model: limit.model,
                    period: limit.period,
                    limitTokens: Math.floor(n),
                  });
                }
                setEditing(false);
              }}
            >
              {translate("limitsPanel.save")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="ml-1"
              onClick={() => {
                setValue(String(limit.limitTokens));
                setEditing(false);
              }}
            >
              {translate("limitsPanel.cancel")}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setEditing(true)}
              disabled={!writeGate.allowed}
              title={writeGate.title}
            >
              {translate("limitsPanel.edit")}
            </Button>
            <Button
              variant="destructive"
              size="sm"
              className="ml-1"
              onClick={onDelete}
              disabled={!writeGate.allowed}
              title={writeGate.title}
            >
              {translate("limitsPanel.delete")}
            </Button>
          </>
        )}
      </TableCell>
    </TableRow>
  );
}

// ---------------------------------------------------------------------------
// Add-limit form
// ---------------------------------------------------------------------------

function AddLimitForm({
  models,
  onSave,
}: {
  models: string[];
  onSave: (input: TokenLimitInput) => Promise<void>;
}): React.JSX.Element {
  const writeGate = useCanWrite("operator");
  const [scopeType, setScopeType] = useState<LimitScopeType>("global");
  const [scopeId, setScopeId] = useState("");
  const [model, setModel] = useState("");
  const [period, setPeriod] = useState<LimitPeriod>("day");
  const [limitTokens, setLimitTokens] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (): Promise<void> => {
    setError(null);
    const n = Number(limitTokens);
    if (!Number.isFinite(n) || n <= 0) {
      setError(translate("limitsPanel.enterAPositiveTokenLimit"));
      return;
    }
    if (scopeType !== "global" && scopeId.trim() === "") {
      setError(translate("limitsPanel.aScopeTypeLimitNeedsA", { scopeType, scopeType2: scopeType }));
      return;
    }
    setSaving(true);
    try {
      await onSave({
        scopeType,
        scopeId: scopeType === "global" ? null : scopeId.trim(),
        model: model === "" ? null : model,
        period,
        limitTokens: Math.floor(n),
      });
      setLimitTokens("");
      setScopeId("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save limit.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-4 border-t border-border pt-3">
      <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {translate("limitsPanel.addUpdateALimit")}
      </div>
      <div className="flex flex-wrap items-end gap-2 text-xs">
        <label className="flex flex-col text-muted-foreground">
          {translate("limitsPanel.scope")}
          <select
            value={scopeType}
            onChange={(e) => setScopeType(e.target.value as LimitScopeType)}
            className="rounded border border-border px-1 py-1"
          >
            <option value="global">{translate("limitsPanel.global")}</option>
            <option value="user">{translate("limitsPanel.perUser")}</option>
            <option value="flow">{translate("limitsPanel.perFlow")}</option>
          </select>
        </label>
        {scopeType !== "global" && (
          <label className="flex flex-col text-muted-foreground">
            {scopeType === "user" ? translate("limitsPanel.userId") : translate("limitsPanel.flowId")}
            <input
              value={scopeId}
              onChange={(e) => setScopeId(e.target.value)}
              className="rounded border border-border px-1 py-1"
            />
          </label>
        )}
        <label className="flex flex-col text-muted-foreground">
          {translate("limitsPanel.model")}
          <select
            value={model}
            onChange={(e) => setModel(e.target.value)}
            className="rounded border border-border px-1 py-1"
          >
            <option value="">{translate("limitsPanel.allModels")}</option>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-muted-foreground">
          {translate("limitsPanel.period")}
          <select
            value={period}
            onChange={(e) => setPeriod(e.target.value as LimitPeriod)}
            className="rounded border border-border px-1 py-1"
          >
            <option value="day">{translate("limitsPanel.perDay")}</option>
            <option value="week">{translate("limitsPanel.perWeek")}</option>
            <option value="month">{translate("limitsPanel.perMonth")}</option>
          </select>
        </label>
        <label className="flex flex-col text-muted-foreground">
          {translate("limitsPanel.limitTokens")}
          <input
            type="number"
            min={1}
            value={limitTokens}
            onChange={(e) => setLimitTokens(e.target.value)}
            placeholder={translate("limitsPanel.limitHint")}
            className="w-32 rounded border border-border px-1 py-1"
          />
        </label>
        <Button
          variant="primary"
          size="sm"
          onClick={() => void submit()}
          disabled={saving || !writeGate.allowed}
          title={writeGate.title}
        >
          {saving ? translate("limitsPanel.saving") : translate("limitsPanel.saveLimit")}
        </Button>
      </div>
      {error !== null && <p className="mt-1 text-xs text-danger">{error}</p>}
    </div>
  );
}
