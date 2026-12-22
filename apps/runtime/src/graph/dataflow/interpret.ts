// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Dataflow interpreter for tool programs (ADR 0054).
 *
 * Runs a program and carries, with every value, the label of where it came
 * from — the CaMeL idea: the question "where does this argument come from" is
 * answered by following the value instead of comparing texts. The provenance
 * registry (ADR 0047) only says what a literal in the program is worth.
 *
 * The rules:
 * - A tool result carries the label of its tool, joined with whatever
 *   untrusted value went into the call.
 * - A value passed on unchanged keeps its label. A computed value (joined
 *   text, arithmetic) is at best `unknown`, unless the user stated exactly
 *   that value: otherwise a program could spell any address out of letters
 *   the user happened to type.
 * - A choice made on untrusted data makes the outcome untrusted: the result
 *   of a condition, the variables a branch assigns, a filtered list.
 * - WHETHER a call happens is not an argument's origin. A program that mails
 *   the user's own address depending on a document still mails the user's
 *   own address.
 *
 * Nothing of the host is reachable: values live in their own representation,
 * properties are map lookups, and every callable is in the tables below.
 * Values are immutable; assignments replace what the variable holds.
 */

import {
  isFieldName,
  type OriginInfo,
  type ProvenanceRegistry,
  type ValueOrigin,
} from "../provenance/registry.js";
import { MAX_LABEL_SOURCES } from "../provenance/labels.js";
import {
  parseProgram,
  type Expr,
  type FunctionNode,
  type Pattern,
  type Stmt,
} from "./parse.js";

export type DataflowLabel = OriginInfo;

const RANK: Record<ValueOrigin, number> = { trusted: 0, unknown: 1, untrusted: 2 };
/** Neutral element of {@link joinLabels}: says nothing against a value. */
const CLEAN: DataflowLabel = { origin: "trusted", sources: [] };
const UNKNOWN: DataflowLabel = { origin: "unknown", sources: [] };

export function joinLabels(a: DataflowLabel, b: DataflowLabel): DataflowLabel {
  if (a === b || b === CLEAN) return a;
  if (a === CLEAN) return b;
  const worse = RANK[a.origin] >= RANK[b.origin] ? a : b;
  if (a.origin !== b.origin) return worse;
  return {
    origin: worse.origin,
    sources: [...new Set([...a.sources, ...b.sources])].slice(0, MAX_LABEL_SOURCES),
  };
}

type Primitive = string | number | boolean | null | undefined;

interface PrimitiveValue { k: "p"; v: Primitive; l: DataflowLabel }
interface ListValue { k: "a"; v: readonly Value[]; l: DataflowLabel }
interface ObjectValue { k: "o"; v: ReadonlyMap<string, Value>; l: DataflowLabel }
interface ClosureValue { k: "f"; fn: FunctionNode; scope: Scope; l: DataflowLabel }
interface BuiltinValue { k: "b"; name: string; l: DataflowLabel }
type Value = PrimitiveValue | ListValue | ObjectValue | ClosureValue | BuiltinValue;

/** A mistake in the program; the message goes back to the model. */
export class ProgramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProgramError";
  }
}

/** The program used more than it may. Not catchable by the program. */
export class ProgramLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProgramLimitError";
  }
}

/** `throw` in a program, and a refused tool call. */
class Thrown extends Error {
  constructor(readonly value: Value) {
    super("thrown");
  }
}
/** `fail(message)`. */
class Failed extends Error {
  constructor(readonly value: Value) {
    super("failed");
  }
}

const MAX_STEPS = 200_000;
/** Characters and list slots a program may create. */
const MAX_ALLOCATED = 20_000_000;
const MAX_STRING = 1_000_000;
const MAX_CALL_DEPTH = 40;
/** Look-ups of computed values in the registry; later ones stay `unknown`. */
const MAX_GROUNDED = 2_000;
const MAX_GROUNDED_LENGTH = 1_000;
/** Statements between two breaks for everything else the process does. */
const YIELD_EVERY = 5_000;

interface Binding { value: Value; constant: boolean }
interface Scope {
  vars: Map<string, Binding>;
  parent: Scope | undefined;
  /** Function boundary: an inner function must not assign beyond it. */
  fn: boolean;
}

type Completion =
  | { t: "ret"; v: Value }
  | { t: "break" }
  | { t: "continue" }
  | undefined;

export interface DataflowCall {
  toolRef: string;
  args: Record<string, unknown>;
  /** Origin of the argument at a (dotted) address; undefined when absent. */
  originAt: (path: string) => OriginInfo | undefined;
}

export type DataflowAnswer =
  | { ok: true; content: unknown; label: DataflowLabel }
  | { ok: false; error: string };

export interface LabeledText { text: string; label: DataflowLabel }

export interface DataflowOutcome {
  emitted?: { value: unknown; texts: LabeledText[] };
  error?: LabeledText;
  logs: LabeledText[];
}

const join = (a: DataflowLabel, ...rest: DataflowLabel[]): DataflowLabel =>
  rest.reduce(joinLabels, a);
/** A label that only passes on distrust: for conditions and selectors. */
const suspicion = (l: DataflowLabel): DataflowLabel =>
  l.origin === "untrusted" ? l : CLEAN;

function withLabel<T extends Value>(value: T, l: DataflowLabel): T {
  const label = joinLabels(value.l, l);
  return label === value.l ? value : { ...value, l: label };
}

const prim = (v: Primitive, l: DataflowLabel): PrimitiveValue => ({ k: "p", v, l });
const UNDEFINED = prim(undefined, UNKNOWN);

function truthy(value: Value): boolean {
  return value.k === "p" ? Boolean(value.v) : true;
}

const BUILTINS = new Set([
  "emit", "fail", "String", "Number", "Boolean", "parseInt", "parseFloat",
  "Object.keys", "Object.values", "Object.entries", "Object.fromEntries",
  "Object.assign", "Array.isArray", "Array.from", "JSON.parse", "JSON.stringify",
  "Math.min", "Math.max", "Math.round", "Math.floor", "Math.ceil", "Math.abs",
  "Number.isFinite", "Number.isInteger", "Number.isNaN", "Promise.all",
  "console.log", "console.info", "console.warn", "console.error", "console.debug",
]);
const NAMESPACES = new Set(["Object", "Array", "JSON", "Math", "Number", "Promise", "console"]);

/** Variables a piece of code assigns, and whether it can leave its branch. */
interface Effects { assigned: Set<string>; jumps: boolean }
const effectsCache = new WeakMap<object, Effects>();

function effectsOf(code: readonly Stmt[]): Effects {
  const cached = effectsCache.get(code);
  if (cached !== undefined) return cached;
  const out: Effects = { assigned: new Set(), jumps: false };
  const add = (body: readonly Stmt[]): void => {
    const inner = effectsOf(body);
    for (const name of inner.assigned) out.assigned.add(name);
    if (inner.jumps) out.jumps = true;
  };
  for (const s of code) {
    switch (s.t) {
      case "assign":
        out.assigned.add(s.root);
        break;
      case "ret": case "break": case "continue": case "throw":
        out.jumps = true;
        break;
      case "if":
        add(s.a);
        add(s.b);
        break;
      case "forof": case "block":
        add(s.body);
        break;
      case "loop":
        add(s.init);
        add(s.update);
        add(s.body);
        break;
      case "try":
        add(s.body);
        add(s.handler);
        add(s.fin);
        break;
      case "expr":
        // fail() leaves every branch.
        if (s.e.t === "call" && s.e.f.t === "var" && s.e.f.name === "fail") out.jumps = true;
        break;
      case "let":
        break;
    }
  }
  effectsCache.set(code, out);
  return out;
}

/** Every literal and every assigned name in a program, wherever it stands. */
function survey(
  node: unknown,
  out: { literals: Set<Primitive>; assigned: Set<string> },
): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) survey(item, out);
    return;
  }
  const record = node as Record<string, unknown>;
  if (record.t === "lit") out.literals.add(record.v as Primitive);
  if (record.t === "assign") out.assigned.add(record.root as string);
  for (const inner of Object.values(record)) survey(inner, out);
}

export interface DataflowOptions {
  source: string;
  /** Function name in the program → tool ref. */
  tools: ReadonlyMap<string, string>;
  call: (call: DataflowCall) => Promise<DataflowAnswer>;
  /** What the user said and which values are known; absent: nothing is. */
  registry?: ProvenanceRegistry;
  signal?: AbortSignal;
}

class Interpreter {
  private steps = 0;
  private allocated = 0;
  private grounded = 0;
  private yieldedAt = 0;
  private depth = 0;
  /** Label of the decisions that led to the current statement. */
  private pc: DataflowLabel = CLEAN;
  /** Every variable the program assigns anywhere. */
  private readonly assigned = new Set<string>();
  private emitted: Value | undefined;
  private readonly logs: LabeledText[] = [];
  private readonly literals = new Map<Primitive, DataflowLabel>();

  constructor(private readonly options: DataflowOptions) {}

  async run(): Promise<DataflowOutcome> {
    const program = parseProgram(this.options.source);
    // Before the first call: what the program's own constants are worth must
    // not depend on what its tools return later.
    const literals = new Set<Primitive>();
    survey(program, { literals, assigned: this.assigned });
    for (const v of literals) this.literals.set(v, this.ground(v));

    const global: Scope = { vars: new Map(), parent: undefined, fn: true };
    for (const name of this.options.tools.keys()) {
      global.vars.set(name, {
        value: { k: "b", name: `tool:${name}`, l: CLEAN },
        constant: true,
      });
    }
    const top: Scope = { vars: new Map(), parent: global, fn: false };
    let error: LabeledText | undefined;
    let emitted: DataflowOutcome["emitted"];
    try {
      await this.exec(program, top);
      if (this.emitted !== undefined) {
        const texts: LabeledText[] = [];
        this.leaves(this.emitted, CLEAN, (leaf, l) => {
          if (leaf.v !== null && leaf.v !== undefined) {
            texts.push({ text: String(leaf.v), label: l });
          }
        });
        emitted = { value: this.plain(this.emitted) ?? null, texts };
      }
    } catch (err) {
      if (err instanceof Thrown || err instanceof Failed) {
        error = this.errorText(err.value);
      } else if (err instanceof ProgramError || err instanceof ProgramLimitError) {
        error = { text: err.message, label: CLEAN };
      } else throw err;
    }
    return {
      logs: this.logs,
      ...(error !== undefined ? { error } : {}),
      ...(error === undefined && emitted !== undefined ? { emitted } : {}),
    };
  }

  private errorText(value: Value): LabeledText {
    const message = value.k === "o" ? value.v.get("message") : value;
    const l = joinLabels(value.l, message?.l ?? CLEAN);
    return {
      text: message?.k === "p" ? String(message.v) : "The program threw a value.",
      label: l,
    };
  }

  // ── budgets ────────────────────────────────────────────────────────────

  private step(): void {
    if (++this.steps > MAX_STEPS)
      throw new ProgramLimitError("The program runs too long. Process less data per program.");
    if (this.options.signal?.aborted === true)
      throw new ProgramLimitError("The run was cancelled.");
  }
  private allocate(n: number): void {
    this.allocated += n;
    if (this.allocated > MAX_ALLOCATED)
      throw new ProgramLimitError("The program uses too much memory. Process less data per program.");
  }
  private text(s: string): string {
    if (s.length > MAX_STRING) throw new ProgramLimitError("A text in the program is too long.");
    this.allocate(s.length);
    return s;
  }
  private list(items: readonly Value[], l: DataflowLabel): ListValue {
    this.allocate(items.length);
    return { k: "a", v: items, l };
  }
  private object(entries: Map<string, Value>, l: DataflowLabel): ObjectValue {
    this.allocate(entries.size);
    return { k: "o", v: entries, l };
  }

  // ── labels ─────────────────────────────────────────────────────────────

  /** What the registry knows about a constant. */
  private ground(v: Primitive): DataflowLabel {
    const registry = this.options.registry;
    if (registry === undefined || ++this.grounded > MAX_GROUNDED) return UNKNOWN;
    if (typeof v === "string" && v.length > MAX_GROUNDED_LENGTH) return UNKNOWN;
    if (typeof v === "string") return v.trim() === "" ? CLEAN : registry.originOf(v);
    return typeof v === "number" ? registry.originOfNumber(v) : UNKNOWN;
  }

  /** Label of a value built from others; see the rules at the top. */
  private computed(v: Primitive, inputs: readonly DataflowLabel[]): PrimitiveValue {
    this.step();
    if (typeof v === "string") this.text(v);
    const l = join(CLEAN, ...inputs);
    if (l.origin === "untrusted") return prim(v, l);
    const known = this.ground(v);
    return prim(v, known === CLEAN ? UNKNOWN : known);
  }

  /** Visits the primitive leaves of a value with their full label. */
  private leaves(
    value: Value,
    l: DataflowLabel,
    visit: (leaf: PrimitiveValue, l: DataflowLabel) => void,
  ): void {
    this.step();
    const label = joinLabels(l, value.l);
    switch (value.k) {
      case "p":
        visit(value, label);
        break;
      case "a":
        for (const item of value.v) this.leaves(item, label, visit);
        break;
      case "o":
        for (const item of value.v.values()) this.leaves(item, label, visit);
        break;
      default:
        break;
    }
  }

  /** The worst label in a value. */
  private deepLabel(value: Value): DataflowLabel {
    let l = value.l;
    this.leaves(value, CLEAN, (_leaf, leaf) => {
      l = joinLabels(l, leaf);
    });
    return l;
  }

  /** What an argument policy is told about the argument at `path`. */
  private originAt(args: Value, path: string): OriginInfo | undefined {
    let at: Value = args;
    for (const part of path.split(".")) {
      const next: Value | undefined =
        at.k === "o"
          ? at.v.get(part)
          : at.k === "a" && /^\d+$/.test(part)
            ? at.v[Number(part)]
            : undefined;
      if (next === undefined) return undefined;
      at = withLabel(next, at.l);
    }
    if (at.k === "p") return at.l;
    // In a container, constants nobody vouched for (a flag, a page size) are
    // normal; a text nobody vouched for is not. Same as originOfArgument.
    let l: DataflowLabel = suspicion(at.l);
    let vouched = false;
    this.leaves(at, CLEAN, (leaf, leafLabel) => {
      if (leafLabel.origin === "untrusted") l = joinLabels(l, leafLabel);
      else if (typeof leaf.v === "string" && leaf.v.trim() !== "") {
        l = joinLabels(l, leafLabel);
        vouched = true;
      }
    });
    this.keys(at, (key) => {
      const label = this.ground(key);
      if (label.origin === "untrusted" || !isFieldName(key)) l = joinLabels(l, label);
    });
    return l.origin === "trusted" && !vouched ? UNKNOWN : l;
  }

  /** Visits every object key inside a value. */
  private keys(value: Value, visit: (key: string) => void): void {
    this.step();
    if (value.k === "a") {
      for (const item of value.v) this.keys(item, visit);
    } else if (value.k === "o") {
      for (const [key, item] of value.v) {
        visit(key);
        this.keys(item, visit);
      }
    }
  }

  // ── conversion ─────────────────────────────────────────────────────────

  private plain(value: Value): unknown {
    this.step();
    switch (value.k) {
      case "p":
        if (typeof value.v === "string") this.allocate(value.v.length);
        return value.v;
      case "a":
        return value.v.map((item) => this.plain(item) ?? null);
      case "o": {
        const out: Record<string, unknown> = {};
        for (const [key, item] of value.v) {
          const inner = this.plain(item);
          if (inner === undefined) continue;
          // defineProperty: a key named __proto__ stays a key.
          Object.defineProperty(out, key, {
            value: inner, enumerable: true, writable: true, configurable: true,
          });
        }
        return out;
      }
      default:
        throw new ProgramError("A function cannot be used as data.");
    }
  }

  private fromPlain(v: unknown, l: DataflowLabel, depth = 0): Value {
    this.step();
    if (depth > 64) throw new ProgramLimitError("The data is nested too deeply.");
    if (Array.isArray(v)) {
      return this.list(v.map((item) => this.fromPlain(item, l, depth + 1)), l);
    }
    if (v !== null && typeof v === "object") {
      const entries = new Map<string, Value>();
      for (const [key, item] of Object.entries(v)) {
        entries.set(key, this.fromPlain(item, l, depth + 1));
      }
      return this.object(entries, l);
    }
    if (typeof v === "string") return prim(this.text(v), l);
    return prim(
      typeof v === "number" || typeof v === "boolean" || v === null ? v : undefined,
      l,
    );
  }

  private string(value: Value): string {
    if (value.k === "p") return String(value.v);
    const text = JSON.stringify(this.plain(value));
    return this.text(text);
  }

  // ── scopes ─────────────────────────────────────────────────────────────

  private lookup(scope: Scope, name: string): Binding | undefined {
    for (let s: Scope | undefined = scope; s !== undefined; s = s.parent) {
      const found = s.vars.get(name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  private assign(scope: Scope, name: string, value: Value): void {
    let outside = false;
    for (let s: Scope | undefined = scope; s !== undefined; s = s.parent) {
      const found = s.vars.get(name);
      if (found !== undefined) {
        // An assignment hidden in a function would escape the analysis of
        // what a branch changes.
        if (outside)
          throw new ProgramError(
            `A function cannot change ${name}, which is declared outside of it. Use for...of.`,
          );
        found.value = withLabel(value, this.pc);
        return;
      }
      if (s.fn) outside = true;
    }
    throw new ProgramError(`${name} is not defined.`);
  }

  /** Marks what a branch may have changed, whether or not it was taken. */
  private distrust(scope: Scope, names: Iterable<string>, l: DataflowLabel): void {
    for (const name of names) {
      const found = this.lookup(scope, name);
      if (found !== undefined) found.value = withLabel(found.value, l);
    }
  }

  private bind(pat: Pattern, value: Value, scope: Scope, constant: boolean): Promise<void> {
    return this.bindInner(pat, withLabel(value, this.pc), scope, constant);
  }

  private async bindInner(
    pat: Pattern, given: Value, scope: Scope, constant: boolean,
  ): Promise<void> {
    let value = given;
    if (pat.def !== undefined && value.k === "p" && value.v === undefined) {
      value = withLabel(await this.eval(pat.def, scope), suspicion(value.l));
    }
    switch (pat.t) {
      case "id":
        scope.vars.set(pat.name, { value, constant });
        return;
      case "objpat":
        for (const { key, pat: inner } of pat.props) {
          await this.bindInner(
            inner,
            this.member(value, prim(key, CLEAN), false),
            scope,
            constant,
          );
        }
        return;
      case "arrpat":
        if (value.k !== "a") throw new ProgramError("Only a list can be taken apart with [...].");
        for (const [i, inner] of pat.items.entries()) {
          if (inner !== null) {
            await this.bindInner(
              inner,
              withLabel(value.v[i] ?? UNDEFINED, value.l),
              scope,
              constant,
            );
          }
        }
    }
  }

  // ── statements ─────────────────────────────────────────────────────────

  private async exec(code: readonly Stmt[], scope: Scope): Promise<Completion> {
    for (const s of code) {
      const done = await this.statement(s, scope);
      if (done !== undefined) return done;
    }
    return undefined;
  }

  private inner(parent: Scope): Scope {
    return { vars: new Map(), parent, fn: false };
  }

  /**
   * Runs code whose execution depends on `cause`. On untrusted data, what it
   * assigns becomes untrusted whichever way the decision went; code that can
   * leave the branch makes everything after it depend on the decision too.
   */
  private async guarded(
    cause: DataflowLabel,
    code: readonly Stmt[][],
    scope: Scope,
    run: () => Promise<Completion>,
  ): Promise<Completion> {
    const l = suspicion(cause);
    if (l === CLEAN) return run();
    const before = this.pc;
    const effects = code.map(effectsOf);
    this.pc = joinLabels(this.pc, l);
    let done: Completion;
    try {
      done = await run();
    } finally {
      if (!effects.some((e) => e.jumps)) this.pc = before;
    }
    for (const e of effects) this.distrust(scope, e.assigned, l);
    // A jump also decides what did NOT run any more, and that can be anything.
    if (effects.some((e) => e.jumps)) this.distrust(scope, this.assigned, l);
    return done;
  }

  private async statement(s: Stmt, scope: Scope): Promise<Completion> {
    this.step();
    if (this.steps - this.yieldedAt > YIELD_EVERY) {
      this.yieldedAt = this.steps;
      await new Promise((resolve) => setImmediate(resolve));
    }
    switch (s.t) {
      case "let":
        await this.bind(s.pat, await this.eval(s.init, scope), scope, s.constant);
        return undefined;
      case "assign":
        await this.assignment(s, scope);
        return undefined;
      case "expr":
        await this.eval(s.e, scope);
        return undefined;
      case "block":
        return this.exec(s.body, this.inner(scope));
      case "if": {
        const c = await this.eval(s.c, scope);
        return this.guarded(this.conditionLabel(c), [s.a, s.b], scope, () =>
          this.exec(truthy(c) ? s.a : s.b, this.inner(scope)),
        );
      }
      case "forof": {
        const list = await this.eval(s.iter, scope);
        if (list.k !== "a") throw new ProgramError("for...of needs a list.");
        return this.guarded(list.l, [s.body], scope, async () => {
          for (const item of list.v) {
            this.step();
            const at = this.inner(scope);
            await this.bind(s.pat, withLabel(item, list.l), at, true);
            const done = await this.exec(s.body, at);
            if (done?.t === "break") break;
            if (done?.t === "ret") return done;
          }
          return undefined;
        });
      }
      case "loop": {
        const at = this.inner(scope);
        await this.exec(s.init, at);
        for (;;) {
          this.step();
          const test = s.test === null ? undefined : await this.eval(s.test, at);
          const go = test === undefined || truthy(test);
          const done = await this.guarded(
            test === undefined ? CLEAN : this.conditionLabel(test),
            [s.body, s.update],
            at,
            async () => {
              if (!go) return { t: "break" };
              const inner = await this.exec(s.body, this.inner(at));
              if (inner === undefined || inner.t === "continue") {
                await this.exec(s.update, at);
                return undefined;
              }
              return inner;
            },
          );
          if (done?.t === "break") return undefined;
          if (done?.t === "ret") return done;
        }
      }
      case "ret":
        return {
          t: "ret",
          v: withLabel(s.e === null ? UNDEFINED : await this.eval(s.e, scope), this.pc),
        };
      case "break":
      case "continue":
        return { t: s.t };
      case "throw":
        throw new Thrown(withLabel(await this.eval(s.e, scope), this.pc));
      case "try": {
        let done: Completion;
        try {
          done = await this.exec(s.body, this.inner(scope));
        } catch (err) {
          let value: Value;
          if (err instanceof Thrown) value = err.value;
          else if (err instanceof ProgramError)
            value = this.object(new Map([["message", prim(err.message, UNKNOWN)]]), CLEAN);
          else throw err;
          // That something failed says something about the data.
          const cause: DataflowLabel = { origin: "untrusted", sources: ["error"] };
          done = await this.guarded(cause, [s.body, s.handler], scope, async () => {
            const at = this.inner(scope);
            if (s.param !== null) await this.bind(s.param, value, at, true);
            return this.exec(s.handler, at);
          });
        }
        return (await this.exec(s.fin, this.inner(scope))) ?? done;
      }
    }
  }

  /** Label of a decision: a list or object decides only by being there. */
  private conditionLabel(value: Value): DataflowLabel {
    return value.l;
  }

  private async assignment(
    s: Extract<Stmt, { t: "assign" }>,
    scope: Scope,
  ): Promise<void> {
    const binding = this.lookup(scope, s.root);
    if (binding === undefined) throw new ProgramError(`${s.root} is not defined.`);
    if (binding.constant && s.path.length === 0 && s.op !== "push")
      throw new ProgramError(`${s.root} is a constant.`);
    const keys: PrimitiveValue[] = [];
    for (const e of s.path) keys.push(this.key(await this.eval(e, scope)));
    const value = await this.eval(s.e, scope);
    const next = await this.update(binding.value, keys, s.op, value);
    this.assign(scope, s.root, next);
  }

  private async update(
    at: Value, keys: readonly PrimitiveValue[], op: string, value: Value,
  ): Promise<Value> {
    const [key, ...rest] = keys;
    if (key === undefined) {
      switch (op) {
        case "":
          return value;
        case "push":
          if (at.k !== "a" || value.k !== "a") throw new ProgramError("push needs a list.");
          return this.list([...at.v, ...value.v], joinLabels(at.l, suspicion(this.pc)));
        case "??":
        case "||":
        case "&&":
          return this.logical(op, at, async () => value);
        default:
          return this.binary(op, at, value);
      }
    }
    const l = joinLabels(at.l, suspicion(key.l));
    const child = this.member(at, key, false);
    const next = withLabel(await this.update(child, rest, op, value), suspicion(this.pc));
    if (at.k === "o") return this.object(new Map(at.v).set(String(key.v), next), l);
    if (at.k === "a" && typeof key.v === "number" && Number.isInteger(key.v) &&
        key.v >= 0 && key.v <= at.v.length) {
      const items = [...at.v];
      items[key.v] = next;
      return this.list(items, l);
    }
    throw new ProgramError("Only a part of an object or list can be assigned.");
  }

  // ── expressions ────────────────────────────────────────────────────────

  private key(value: Value): PrimitiveValue {
    if (value.k === "p" && (typeof value.v === "string" || typeof value.v === "number"))
      return value;
    throw new ProgramError("A property name must be a text or a number.");
  }

  private member(o: Value, key: PrimitiveValue, opt: boolean): Value {
    const chosen = suspicion(key.l);
    if (o.k === "p" && (o.v === null || o.v === undefined)) {
      if (opt) return prim(undefined, o.l);
      throw new ProgramError(
        `Cannot read ${this.keyName(key)} of ${String(o.v)}.`,
      );
    }
    let out: Value | undefined;
    if (o.k === "o") out = o.v.get(String(key.v));
    else if (key.v === "length" || key.v === "size") {
      if (o.k === "a") return this.computed(o.v.length, [o.l]);
      if (o.k === "p" && typeof o.v === "string") return this.computed(o.v.length, [o.l]);
    } else if (o.k === "a" && /^\d+$/.test(String(key.v))) out = o.v[Number(key.v)];
    else if (o.k === "p" && typeof o.v === "string" && typeof key.v === "number")
      return this.computed(o.v[key.v], [o.l, chosen]);
    // A missing property tells something about the object as well.
    if (out === undefined) return prim(undefined, join(UNKNOWN, o.l, chosen));
    return withLabel(withLabel(out, suspicion(o.l)), chosen);
  }

  /** A property name for an error message; data never gets into one. */
  private keyName(key: PrimitiveValue): string {
    return key.l.origin !== "untrusted" ? `"${String(key.v).slice(0, 60)}"` : "a property";
  }

  private async eval(e: Expr, scope: Scope): Promise<Value> {
    this.step();
    switch (e.t) {
      case "lit":
        return prim(e.v, this.literals.get(e.v) ?? UNKNOWN);
      case "tpl": {
        let s = e.quasis[0] ?? "";
        const labels: DataflowLabel[] = [];
        for (const [i, inner] of e.exprs.entries()) {
          const v = await this.eval(inner, scope);
          labels.push(this.deepLabel(v));
          s = this.text(s + this.string(v) + (e.quasis[i + 1] ?? ""));
        }
        return this.computed(s, labels);
      }
      case "var": {
        const found = this.lookup(scope, e.name);
        if (found !== undefined) return found.value;
        if (BUILTINS.has(e.name) || NAMESPACES.has(e.name))
          return { k: "b", name: e.name, l: CLEAN };
        if (e.name === "Infinity" || e.name === "NaN") return prim(Number(e.name), UNKNOWN);
        throw new ProgramError(`${e.name} is not defined.`);
      }
      case "arr": {
        const items = await this.items(e.items, scope);
        return this.list(items.values, items.label);
      }
      case "obj": {
        const out = new Map<string, Value>();
        let l: DataflowLabel = CLEAN;
        for (const p of e.props) {
          const v = await this.eval(p.e, scope);
          if (p.key === null) {
            if (v.k === "o") {
              for (const [k, inner] of v.v) out.set(k, withLabel(inner, suspicion(v.l)));
              l = joinLabels(l, suspicion(v.l));
            } else if (v.k !== "p" || (v.v !== null && v.v !== undefined))
              throw new ProgramError("Only an object can be spread into an object.");
            continue;
          }
          const key = this.key(
            p.key.t === "lit" ? prim(p.key.v, CLEAN) : await this.eval(p.key, scope),
          );
          l = joinLabels(l, suspicion(key.l));
          out.set(String(key.v), v);
        }
        return this.object(out, l);
      }
      case "fn":
        return { k: "f", fn: e, scope, l: CLEAN };
      case "un": {
        const v = await this.eval(e.e, scope);
        if (e.op === "!") return prim(!truthy(v), joinLabels(UNKNOWN, suspicion(v.l)));
        if (e.op === "typeof") {
          const type = v.k === "p" ? (v.v === null ? "object" : typeof v.v)
            : v.k === "f" || v.k === "b" ? "function" : "object";
          return this.computed(type, [suspicion(v.l)]);
        }
        const n = this.number(v);
        return e.op === "-" ? this.computed(-n, [v.l]) : prim(n, v.l);
      }
      case "bin":
        return this.binary(e.op, await this.eval(e.l, scope), await this.eval(e.r, scope));
      case "log":
        return this.logical(e.op, await this.eval(e.l, scope), () => this.eval(e.r, scope));
      case "cond": {
        const c = await this.eval(e.c, scope);
        const v = await this.eval(truthy(c) ? e.a : e.b, scope);
        return withLabel(v, suspicion(c.l));
      }
      case "mem": {
        if (e.o.t === "var" && NAMESPACES.has(e.o.name) &&
            this.lookup(scope, e.o.name) === undefined && e.p.t === "lit") {
          const name = `${e.o.name}.${String(e.p.v)}`;
          if (BUILTINS.has(name)) return { k: "b", name, l: CLEAN };
          throw new ProgramError(`${name} is not available.`);
        }
        const o = await this.eval(e.o, scope);
        // `a?.b.c` stops as a whole when `a` is missing.
        if (o.k === "p" && o.v === undefined && this.optionalChain(e.o)) return o;
        return this.member(o, this.key(await this.eval(e.p, scope)), e.opt);
      }
      case "new": {
        const args: Value[] = [];
        for (const a of e.args) args.push(await this.eval(a, scope));
        const first = args[0] ?? UNDEFINED;
        if (e.name === "Error")
          return this.object(new Map([["message", first]]), CLEAN);
        return this.unique(first);
      }
      case "call":
        return this.call(e, scope);
    }
  }

  private optionalChain(e: Expr): boolean {
    return (
      (e.t === "mem" && (e.opt || this.optionalChain(e.o))) ||
      (e.t === "call" && (e.opt || this.optionalChain(e.f)))
    );
  }

  private async items(
    list: readonly { spread: boolean; e: Expr }[],
    scope: Scope,
  ): Promise<{ values: Value[]; label: DataflowLabel }> {
    const values: Value[] = [];
    let label: DataflowLabel = CLEAN;
    for (const item of list) {
      const v = await this.eval(item.e, scope);
      if (!item.spread) values.push(v);
      else if (v.k === "a") {
        for (const inner of v.v) values.push(withLabel(inner, suspicion(v.l)));
        label = joinLabels(label, suspicion(v.l));
      } else throw new ProgramError("Only a list can be spread.");
    }
    return { values, label };
  }

  private async logical(
    op: string, l: Value, right: () => Promise<Value>,
  ): Promise<Value> {
    const missing = l.k === "p" && (l.v === null || l.v === undefined);
    const keep = op === "??" ? !missing : op === "||" ? truthy(l) : !truthy(l);
    return keep ? l : withLabel(await right(), suspicion(l.l));
  }

  private number(value: Value): number {
    if (value.k === "p") return Number(value.v);
    throw new ProgramError("A number is needed here.");
  }

  private binary(op: string, l: Value, r: Value): Value {
    const labels = [this.deepLabel(l), this.deepLabel(r)];
    if (op === "===" || op === "!==" || op === "==" || op === "!=") {
      const loose = op.length === 2;
      const same =
        l.k === "p" && r.k === "p"
          ? loose && (l.v ?? null) === null
            ? (r.v ?? null) === null
            : loose && l.v !== null && r.v !== null && typeof l.v !== typeof r.v
              ? String(l.v) === String(r.v)
              : l.v === r.v
          : l === r;
      return prim(op.startsWith("!") ? !same : same, join(UNKNOWN, ...labels.map(suspicion)));
    }
    if (op === "<" || op === ">" || op === "<=" || op === ">=") {
      const text = l.k === "p" && r.k === "p" && typeof l.v === "string" && typeof r.v === "string";
      const a = text ? String((l as PrimitiveValue).v) : this.number(l);
      const b = text ? String((r as PrimitiveValue).v) : this.number(r);
      const v = op === "<" ? a < b : op === ">" ? a > b : op === "<=" ? a <= b : a >= b;
      return prim(v, join(UNKNOWN, ...labels.map(suspicion)));
    }
    if (op === "+") {
      const numeric = (v: Value): boolean => v.k === "p" && typeof v.v !== "string";
      if (!numeric(l) || !numeric(r))
        return this.computed(this.string(l) + this.string(r), labels);
    }
    const a = this.number(l);
    const b = this.number(r);
    const v =
      op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b
        : op === "/" ? a / b : op === "%" ? a % b : a ** b;
    return this.computed(v, labels);
  }

  // ── calls ──────────────────────────────────────────────────────────────

  private async call(e: Extract<Expr, { t: "call" }>, scope: Scope): Promise<Value> {
    const args = async (): Promise<Value[]> => (await this.items(e.args, scope)).values;
    if (e.f.t === "mem" && !(e.f.o.t === "var" && NAMESPACES.has(e.f.o.name) &&
        this.lookup(scope, e.f.o.name) === undefined)) {
      const o = await this.eval(e.f.o, scope);
      if (o.k === "p" && (o.v === null || o.v === undefined) &&
          (e.f.opt || this.optionalChain(e.f.o)))
        return prim(undefined, o.l);
      const name = this.key(await this.eval(e.f.p, scope));
      const own = o.k === "o" ? o.v.get(String(name.v)) : undefined;
      if (own !== undefined && (own.k === "f" || own.k === "b"))
        return this.invoke(own, await args());
      return this.method(o, name, await args());
    }
    const f = await this.eval(e.f, scope);
    if (e.opt && f.k === "p" && (f.v === null || f.v === undefined)) return f;
    return this.invoke(f, await args());
  }

  private async invoke(f: Value, args: readonly Value[]): Promise<Value> {
    if (f.k === "b") return this.builtin(f.name, args);
    if (f.k !== "f") throw new ProgramError("This is not a function.");
    if (++this.depth > MAX_CALL_DEPTH)
      throw new ProgramLimitError("Functions call each other too deeply.");
    const before = this.pc;
    this.pc = joinLabels(this.pc, suspicion(f.l));
    try {
      const scope: Scope = { vars: new Map(), parent: f.scope, fn: true };
      for (const [i, pat] of f.fn.params.entries()) {
        await this.bind(pat, args[i] ?? UNDEFINED, scope, false);
      }
      if (!Array.isArray(f.fn.body)) {
        return withLabel(await this.eval(f.fn.body, scope), this.pc);
      }
      const done = await this.exec(f.fn.body, this.inner(scope));
      return withLabel(done?.t === "ret" ? done.v : UNDEFINED, this.pc);
    } finally {
      this.pc = before;
      this.depth--;
    }
  }

  private unique(list: Value): ListValue {
    if (list.k === "p" && list.v === undefined) return this.list([], CLEAN);
    if (list.k !== "a") throw new ProgramError("A list is needed here.");
    const seen = new Set<unknown>();
    const out: Value[] = [];
    let l = list.l;
    for (const item of list.v) {
      const id = item.k === "p" ? item.v : item;
      if (!seen.has(id)) out.push(item);
      else l = joinLabels(l, suspicion(item.l));
      seen.add(id);
    }
    return this.list(out, l);
  }

  private async tool(name: string, args: readonly Value[]): Promise<Value> {
    const toolRef = this.options.tools.get(name) as string;
    const given = args[0] ?? this.object(new Map(), CLEAN);
    if (given.k !== "o" || args.length > 1)
      throw new ProgramError(`${name} takes one object with the tool's arguments.`);
    const input = suspicion(joinLabels(this.deepLabel(given), this.pc));
    const answer = await this.options.call({
      toolRef,
      args: this.plain(given) as Record<string, unknown>,
      originAt: (path) => this.originAt(given, path),
    });
    if (!answer.ok) {
      const message = prim(answer.error, joinLabels(UNKNOWN, input));
      throw new Thrown(this.object(new Map([["message", message]]), CLEAN));
    }
    return this.fromPlain(answer.content, joinLabels(answer.label, input));
  }

  private async builtin(name: string, args: readonly Value[]): Promise<Value> {
    if (name.startsWith("tool:")) return this.tool(name.slice(5), args);
    const a = args[0] ?? UNDEFINED;
    const pass = (v: Primitive): Value =>
      a.k === "p" ? prim(v, a.l) : this.computed(v, [this.deepLabel(a)]);
    const entries = (): [string, Value][] => {
      if (a.k === "o") return [...a.v];
      if (a.k === "a") return a.v.map((v, i) => [String(i), v]);
      throw new ProgramError(`${name} needs an object.`);
    };
    const keyOf = (k: string): Value => prim(k, joinLabels(a.l, UNKNOWN));
    switch (name) {
      case "emit":
        this.emitted ??= withLabel(a, this.pc);
        return UNDEFINED;
      case "fail":
        throw new Failed(withLabel(a, this.pc));
      case "String":
        return pass(this.string(a));
      case "Number":
        return pass(this.number(a));
      case "parseFloat":
        return pass(Number.parseFloat(this.string(a)));
      case "parseInt":
        return pass(Number.parseInt(this.string(a), 10));
      case "Boolean":
        return prim(truthy(a), joinLabels(UNKNOWN, suspicion(a.l)));
      case "Object.keys":
        return this.list(entries().map(([k]) => keyOf(k)), suspicion(a.l));
      case "Object.values":
        return this.list(entries().map(([, v]) => v), suspicion(a.l));
      case "Object.entries":
        return this.list(
          entries().map(([k, v]) => this.list([keyOf(k), v], suspicion(a.l))),
          suspicion(a.l),
        );
      case "Object.fromEntries": {
        if (a.k !== "a") throw new ProgramError("Object.fromEntries needs a list.");
        const out = new Map<string, Value>();
        let l: DataflowLabel = suspicion(a.l);
        for (const pair of a.v) {
          if (pair.k !== "a") throw new ProgramError("Object.fromEntries needs pairs.");
          const key = this.key(pair.v[0] ?? UNDEFINED);
          l = join(l, suspicion(key.l), suspicion(pair.l));
          out.set(String(key.v), pair.v[1] ?? UNDEFINED);
        }
        return this.object(out, l);
      }
      case "Object.assign": {
        const out = new Map<string, Value>();
        let l: DataflowLabel = CLEAN;
        for (const part of args) {
          if (part.k !== "o") throw new ProgramError("Object.assign needs objects.");
          for (const [k, v] of part.v) out.set(k, v);
          l = joinLabels(l, suspicion(part.l));
        }
        return this.object(out, l);
      }
      case "Array.isArray":
        return prim(a.k === "a", joinLabels(UNKNOWN, suspicion(a.l)));
      case "Array.from":
      case "Promise.all":
        if (a.k !== "a") throw new ProgramError(`${name} needs a list.`);
        return a;
      case "JSON.parse": {
        let parsed: unknown;
        try {
          parsed = JSON.parse(this.string(a));
        } catch {
          throw new Thrown(
            this.object(new Map([["message", prim("The text is not JSON.", a.l)]]), CLEAN),
          );
        }
        return this.fromPlain(parsed, a.l);
      }
      case "JSON.stringify":
        return this.computed(this.string(a.k === "p" && typeof a.v === "string"
          ? prim(JSON.stringify(a.v), a.l) : a), [this.deepLabel(a)]);
      case "Number.isFinite":
      case "Number.isInteger":
      case "Number.isNaN": {
        const test = name === "Number.isFinite" ? Number.isFinite
          : name === "Number.isInteger" ? Number.isInteger : Number.isNaN;
        return prim(a.k === "p" && test(a.v), joinLabels(UNKNOWN, suspicion(a.l)));
      }
      default:
        break;
    }
    if (name.startsWith("Math.")) {
      const numbers = args.map((v) => this.number(v));
      const functions: Record<string, (...n: number[]) => number> = {
        min: Math.min, max: Math.max, round: Math.round,
        floor: Math.floor, ceil: Math.ceil, abs: Math.abs,
      };
      const f = functions[name.slice(5)];
      if (f !== undefined) return this.computed(f(...numbers), args.map((v) => v.l));
    }
    if (name.startsWith("console.")) {
      if (this.logs.length < 200) {
        this.logs.push({
          text: args.map((v) => this.string(v)).join(" ").slice(0, 2000),
          label: join(CLEAN, ...args.map((v) => this.deepLabel(v))),
        });
      }
      return UNDEFINED;
    }
    throw new ProgramError(`${name} is not a function.`);
  }

  private async method(o: Value, key: PrimitiveValue, args: readonly Value[]): Promise<Value> {
    const name = String(key.v);
    if (key.l.origin === "untrusted") throw new ProgramError("This is not a function.");
    if (name === "toString" && o.k === "p") return prim(String(o.v), o.l);
    if (o.k === "a") return this.listMethod(o, name, args);
    if (o.k === "p" && typeof o.v === "string") return this.stringMethod(o, o.v, name, args);
    if (o.k === "p" && typeof o.v === "number" && name === "toFixed") {
      const digits = Math.min(20, Math.max(0, Math.trunc(this.number(args[0] ?? prim(0, CLEAN)))));
      return this.computed(o.v.toFixed(digits || 0), [o.l]);
    }
    throw new ProgramError(`${name} is not a function here.`);
  }

  private stringMethod(
    o: PrimitiveValue, s: string, name: string, args: readonly Value[],
  ): Value {
    const text = (i: number): string => {
      const v = args[i];
      if (v === undefined || v.k === "f" || v.k === "b")
        throw new ProgramError(`${name} needs a text.`);
      return this.string(v);
    };
    const num = (i: number): number | undefined =>
      args[i] === undefined ? undefined : this.number(args[i] as Value);
    const labels = [o.l, ...args.map((v) => this.deepLabel(v))];
    const test = (v: boolean | number): Value =>
      prim(v, join(UNKNOWN, ...labels.map(suspicion)));
    const made = (v: string): Value => this.computed(v, labels);
    switch (name) {
      // Changes nothing about what the value is.
      case "trim": return prim(s.trim(), o.l);
      case "trimStart": return prim(s.trimStart(), o.l);
      case "trimEnd": return prim(s.trimEnd(), o.l);
      case "toLowerCase": return prim(this.text(s.toLowerCase()), o.l);
      case "toUpperCase": return prim(this.text(s.toUpperCase()), o.l);
      case "includes": return test(s.includes(text(0)));
      case "startsWith": return test(s.startsWith(text(0)));
      case "endsWith": return test(s.endsWith(text(0)));
      case "indexOf": return test(s.indexOf(text(0)));
      case "localeCompare": return test(s.localeCompare(text(0)));
      case "slice": return made(s.slice(num(0), num(1)));
      case "substring": return made(s.substring(num(0) ?? 0, num(1)));
      case "charAt": return made(s.charAt(num(0) ?? 0));
      case "at": return made(s.at(num(0) ?? 0) ?? "");
      case "concat": return made(s + args.map((v) => this.string(v)).join(""));
      case "padStart":
      case "padEnd": {
        const width = num(0) ?? 0;
        if (!(width <= 1000)) throw new ProgramError(`${name} is limited to 1000 characters.`);
        const fill = args[1] === undefined ? " " : text(1);
        return made(name === "padStart" ? s.padStart(width, fill) : s.padEnd(width, fill));
      }
      case "replace": {
        const at = s.indexOf(text(0));
        return made(at === -1 ? s : s.slice(0, at) + text(1) + s.slice(at + text(0).length));
      }
      case "replaceAll": {
        const parts = s.split(text(0));
        if (parts.length * text(1).length > MAX_STRING)
          throw new ProgramLimitError("A text in the program is too long.");
        return made(parts.join(text(1)));
      }
      case "split": {
        this.allocate(s.length);
        const parts = args.length === 0 ? [s] : s.split(text(0));
        return this.list(parts.map((p) => this.computed(p, labels)), suspicion(join(CLEAN, ...labels)));
      }
      default:
        throw new ProgramError(`${name} is not available on a text.`);
    }
  }

  private async listMethod(
    o: ListValue, name: string, args: readonly Value[],
  ): Promise<Value> {
    const item = (i: number): Value => withLabel(o.v[i] as Value, suspicion(o.l));
    const f = args[0] ?? UNDEFINED;
    const apply = (i: number): Promise<Value> => {
      this.step();
      return this.invoke(f, [item(i), prim(i, UNKNOWN)]);
    };
    const num = (i: number): number | undefined =>
      args[i] === undefined ? undefined : this.number(args[i] as Value);
    let l: DataflowLabel = o.l;
    switch (name) {
      case "map": {
        const out: Value[] = [];
        for (let i = 0; i < o.v.length; i++) out.push(await apply(i));
        return this.list(out, l);
      }
      case "flatMap":
      case "flat": {
        const out: Value[] = [];
        for (let i = 0; i < o.v.length; i++) {
          const v = name === "flat" ? item(i) : await apply(i);
          if (v.k === "a") {
            for (const inner of v.v) out.push(withLabel(inner, suspicion(v.l)));
            l = joinLabels(l, suspicion(v.l));
          } else out.push(v);
        }
        return this.list(out, l);
      }
      case "forEach":
        for (let i = 0; i < o.v.length; i++) await apply(i);
        return UNDEFINED;
      case "filter": {
        const out: Value[] = [];
        for (let i = 0; i < o.v.length; i++) {
          const keep = await apply(i);
          l = joinLabels(l, suspicion(keep.l));
          if (truthy(keep)) out.push(o.v[i] as Value);
        }
        return this.list(out, l);
      }
      case "find":
      case "findIndex":
      case "some":
      case "every": {
        let seen: DataflowLabel = suspicion(l);
        let at = -1;
        for (let i = 0; i < o.v.length; i++) {
          const hit = await apply(i);
          seen = joinLabels(seen, suspicion(hit.l));
          if (truthy(hit) !== (name === "every")) {
            at = i;
            break;
          }
        }
        if (name === "find")
          return at === -1 ? prim(undefined, joinLabels(UNKNOWN, seen)) : withLabel(item(at), seen);
        const v = name === "findIndex" ? at : name === "some" ? at !== -1 : at === -1;
        return prim(v, joinLabels(UNKNOWN, seen));
      }
      case "reduce": {
        let i = 0;
        if (args[1] === undefined && o.v.length === 0)
          throw new ProgramError("reduce of an empty list needs a start value.");
        let acc = args[1] ?? item(i++);
        for (; i < o.v.length; i++) {
          this.step();
          acc = await this.invoke(f, [acc, item(i), prim(i, UNKNOWN)]);
        }
        return withLabel(acc, suspicion(l));
      }
      case "sort": {
        const items = o.v.map((_v, i) => item(i));
        const order = async (a: Value, b: Value): Promise<number> => {
          this.step();
          if (args[0] === undefined) {
            l = join(l, suspicion(a.l), suspicion(b.l));
            const [x, y] = [this.string(a), this.string(b)];
            return x < y ? -1 : x > y ? 1 : 0;
          }
          const v = await this.invoke(f, [a, b]);
          l = joinLabels(l, suspicion(v.l));
          return this.number(v);
        };
        const sorted = await this.mergeSort(items, order);
        return this.list(sorted, l);
      }
      case "reverse":
      case "toReversed":
        return this.list([...o.v].reverse(), l);
      case "slice":
        for (const a of args) l = joinLabels(l, suspicion(a.l));
        return this.list(o.v.slice(num(0), num(1)), l);
      case "concat": {
        const out = [...o.v];
        for (const a of args) {
          if (a.k === "a") {
            out.push(...a.v);
            l = joinLabels(l, suspicion(a.l));
          } else out.push(a);
        }
        return this.list(out, l);
      }
      case "at": {
        const i = num(0) ?? 0;
        const v = o.v.at(i);
        return withLabel(v ?? UNDEFINED, join(suspicion(o.l), suspicion(f.l)));
      }
      case "includes":
      case "has":
      case "indexOf": {
        const at = o.v.findIndex((v) => v === f || (v.k === "p" && f.k === "p" && v.v === f.v));
        const seen = join(UNKNOWN, suspicion(this.deepLabel(o)), suspicion(f.l));
        return prim(name === "indexOf" ? at : at !== -1, seen);
      }
      case "join": {
        const sep = args[0] === undefined ? "," : this.string(f);
        this.allocate(sep.length * o.v.length);
        const parts = o.v.map((v) =>
          v.k === "p" && (v.v === null || v.v === undefined) ? "" : this.text(this.string(v)),
        );
        return this.computed(parts.join(sep), [this.deepLabel(o), f.l]);
      }
      case "push":
        throw new ProgramError("push can only be used as a statement on a variable.");
      default:
        throw new ProgramError(`${name} is not available on a list.`);
    }
  }

  private async mergeSort(
    items: Value[],
    order: (a: Value, b: Value) => Promise<number>,
  ): Promise<Value[]> {
    if (items.length < 2) return items;
    const mid = items.length >> 1;
    const a = await this.mergeSort(items.slice(0, mid), order);
    const b = await this.mergeSort(items.slice(mid), order);
    const out: Value[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const first = (await order(a[i] as Value, b[j] as Value)) <= 0;
      out.push((first ? a[i++] : b[j++]) as Value);
    }
    return [...out, ...a.slice(i), ...b.slice(j)];
  }
}

/**
 * Runs a tool program. Mistakes in it come back as `error`; only a failure of
 * the host throws. {@link ProgramSyntaxError} is thrown before anything runs.
 */
export function runDataflowProgram(options: DataflowOptions): Promise<DataflowOutcome> {
  return new Interpreter(options).run();
}
