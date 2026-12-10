// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Parser for tool programs run by the dataflow interpreter (ADR 0054).
 *
 * Accepts the part of JavaScript a tool program needs and refuses the rest
 * with a message the model can act on. The subset is the security boundary:
 * what has no syntax here (classes, `this`, regular expressions, `eval`,
 * prototypes, modules) cannot be reached from a program.
 */

/** A program the interpreter does not accept; the message is model-facing. */
export class ProgramSyntaxError extends Error {
  constructor(message: string, line: number) {
    super(`Line ${line}: ${message}`);
    this.name = "ProgramSyntaxError";
  }
}

export type Pattern =
  | { t: "id"; name: string; def?: Expr }
  | { t: "objpat"; props: { key: string; pat: Pattern }[]; def?: Expr }
  | { t: "arrpat"; items: (Pattern | null)[]; def?: Expr };

export interface FunctionNode {
  t: "fn";
  params: Pattern[];
  /** An expression body, or statements. */
  body: Expr | Stmt[];
}

export type Expr =
  | { t: "lit"; v: string | number | boolean | null | undefined }
  | { t: "tpl"; quasis: string[]; exprs: Expr[] }
  | { t: "var"; name: string }
  | { t: "arr"; items: { spread: boolean; e: Expr }[] }
  | { t: "obj"; props: { key: Expr | null; e: Expr }[] }
  | { t: "un"; op: string; e: Expr }
  | { t: "bin"; op: string; l: Expr; r: Expr }
  | { t: "log"; op: string; l: Expr; r: Expr }
  | { t: "cond"; c: Expr; a: Expr; b: Expr }
  | { t: "mem"; o: Expr; p: Expr; opt: boolean }
  | { t: "call"; f: Expr; args: { spread: boolean; e: Expr }[]; opt: boolean }
  | { t: "new"; name: string; args: Expr[] }
  | FunctionNode;

export type Stmt =
  | { t: "let"; pat: Pattern; init: Expr; constant: boolean }
  | { t: "assign"; root: string; path: Expr[]; op: string; e: Expr }
  | { t: "expr"; e: Expr }
  | { t: "if"; c: Expr; a: Stmt[]; b: Stmt[] }
  | { t: "forof"; pat: Pattern; iter: Expr; body: Stmt[] }
  | { t: "loop"; init: Stmt[]; test: Expr | null; update: Stmt[]; body: Stmt[] }
  | { t: "ret"; e: Expr | null }
  | { t: "break" }
  | { t: "continue" }
  | { t: "throw"; e: Expr }
  | { t: "try"; body: Stmt[]; param: Pattern | null; handler: Stmt[]; fin: Stmt[] }
  | { t: "block"; body: Stmt[] };

interface Token {
  k: "num" | "str" | "tpl" | "name" | "punct" | "eof";
  s: string;
  num?: number;
  quasis?: string[];
  exprs?: Token[][];
  line: number;
  /** A line break precedes this token (automatic semicolons). */
  nl: boolean;
}

const PUNCTUATION = [
  "...", "===", "!==", "**=", "??=", "||=", "&&=",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--",
  "+=", "-=", "*=", "/=", "%=", "**",
  "{", "}", "(", ")", "[", "]", ";", ",", "<", ">", "+", "-", "*", "/", "%",
  "!", "?", ":", "=", ".",
];

const MAX_TOKENS = 20_000;
const MAX_DEPTH = 100;

const REFUSED_WORDS: Record<string, string> = {
  class: "classes are not available",
  this: "`this` is not available",
  import: "imports are not available; use the provided tool functions",
  require: "imports are not available; use the provided tool functions",
  eval: "eval is not available",
  switch: "switch is not available; use if/else",
  do: "do/while is not available; use while",
  delete: "delete is not available; build a new object instead",
  yield: "generators are not available",
  with: "`with` is not available",
  in: "`in` is not available; use Object.keys(...).includes(...)",
  instanceof: "instanceof is not available",
  process: "process is not available",
  globalThis: "globalThis is not available",
  var: "use let or const",
};

const ESCAPES: Record<string, string> = {
  n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0",
};

function tokenize(src: string, startLine = 1): Token[] {
  const out: Token[] = [];
  let i = 0;
  let line = startLine;
  let nl = false;
  const fail = (message: string): never => {
    throw new ProgramSyntaxError(message, line);
  };
  const push = (token: Omit<Token, "line" | "nl">): void => {
    if (out.length >= MAX_TOKENS) fail("the program is too long");
    out.push({ ...token, line, nl });
    nl = false;
  };
  /** Reads one escape after a backslash at `i`. */
  const readEscape = (): string => {
    const c = src[++i] ?? fail("unfinished string");
    i++;
    if (c === "\n") {
      line++;
      return "";
    }
    const hex =
      c === "x"
        ? /^[0-9a-fA-F]{2}/.exec(src.slice(i, i + 2))
        : c === "u"
          ? /^(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]{1,6}\})/.exec(src.slice(i, i + 8))
          : null;
    if (hex !== null) {
      i += hex[0].length;
      const code = Number.parseInt(hex[0].replace(/[{}]/g, ""), 16);
      if (code > 0x10ffff) fail("invalid character escape");
      return String.fromCodePoint(code);
    }
    return ESCAPES[c] ?? c;
  };
  while (i < src.length) {
    const c = src[i] as string;
    if (c === "\n") {
      line++;
      nl = true;
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end === -1) fail("unfinished comment");
      line += src.slice(i, end).split("\n").length - 1;
      i = end + 2;
      continue;
    }
    const num = /^(?:0x[0-9a-fA-F]+|(?:\d[\d_]*\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(
      src.slice(i, i + 64),
    );
    if (num !== null) {
      i += num[0].length;
      push({ k: "num", s: num[0], num: Number(num[0].replaceAll("_", "")) });
      continue;
    }
    if (c === '"' || c === "'") {
      let s = "";
      i++;
      while (src[i] !== c) {
        if (i >= src.length || src[i] === "\n") fail("unfinished string");
        if (src[i] === "\\") s += readEscape();
        else s += src[i++];
      }
      i++;
      push({ k: "str", s });
      continue;
    }
    if (c === "`") {
      const quasis: string[] = [];
      const exprs: Token[][] = [];
      let s = "";
      i++;
      while (src[i] !== "`") {
        if (i >= src.length) fail("unfinished template string");
        if (src[i] === "\\") s += readEscape();
        else if (src[i] === "$" && src[i + 1] === "{") {
          quasis.push(s);
          s = "";
          i += 2;
          const from = i;
          i = endOfHole(src, i);
          if (i === -1) fail("unfinished template string");
          const hole = src.slice(from, i);
          exprs.push(tokenize(hole, line));
          line += hole.split("\n").length - 1;
          i++;
        } else {
          if (src[i] === "\n") line++;
          s += src[i++];
        }
      }
      i++;
      quasis.push(s);
      push({ k: "tpl", s: "", quasis, exprs });
      continue;
    }
    const name = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 256));
    if (name !== null) {
      i += name[0].length;
      push({ k: "name", s: name[0] });
      continue;
    }
    const punct = PUNCTUATION.find((p) => src.startsWith(p, i));
    if (punct === undefined) return fail(`unexpected character ${JSON.stringify(c)}`);
    // `a?.5:b` is a conditional, not optional chaining.
    if (punct === "?." && /\d/.test(src[i + 2] ?? "")) {
      i += 1;
      push({ k: "punct", s: "?" });
      continue;
    }
    if (punct === "/" || punct === "/=") {
      const prev = out.at(-1);
      const operand =
        prev !== undefined &&
        (prev.k === "num" || prev.k === "str" || prev.k === "tpl" ||
          (prev.k === "name" && !["return", "await", "typeof"].includes(prev.s)) ||
          prev.s === ")" || prev.s === "]" || prev.s === "}");
      if (!operand)
        fail("regular expressions are not available; use includes, split or startsWith");
    }
    i += punct.length;
    push({ k: "punct", s: punct });
  }
  out.push({ k: "eof", s: "", line, nl: true });
  return out;
}

/** Index of the `}` that closes a template hole opened before `from`. */
function endOfHole(src: string, from: number): number {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (c === '"' || c === "'") {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === "\\") i++;
    } else if (c === "`") {
      for (i++; i < src.length && src[i] !== "`"; i++) {
        if (src[i] === "\\") i++;
        else if (src[i] === "$" && src[i + 1] === "{") {
          i = endOfHole(src, i + 2);
          if (i === -1) return -1;
        }
      }
    }
  }
  return -1;
}

const BINARY: Record<string, number> = {
  "??": 1, "||": 2, "&&": 3,
  "==": 4, "!=": 4, "===": 4, "!==": 4,
  "<": 5, ">": 5, "<=": 5, ">=": 5,
  "+": 6, "-": 6, "*": 7, "/": 7, "%": 7, "**": 8,
};
const ASSIGN = new Set(["=", "+=", "-=", "*=", "/=", "%=", "??=", "||=", "&&="]);

class Parser {
  private i = 0;
  private depth = 0;
  constructor(private readonly tokens: Token[]) {}

  private get cur(): Token {
    return this.tokens[this.i] as Token;
  }
  private peek(n = 1): Token {
    return (this.tokens[this.i + n] ?? this.tokens.at(-1)) as Token;
  }
  private fail(message: string): never {
    throw new ProgramSyntaxError(message, this.cur.line);
  }
  private is(s: string): boolean {
    return (this.cur.k === "punct" || this.cur.k === "name") && this.cur.s === s;
  }
  private eat(s: string): boolean {
    if (!this.is(s)) return false;
    this.i++;
    return true;
  }
  private expect(s: string): void {
    if (!this.eat(s)) {
      this.fail(`expected "${s}"${this.cur.k === "eof" ? " before the end" : ""}`);
    }
  }
  private nested<T>(f: () => T): T {
    if (++this.depth > MAX_DEPTH) this.fail("the program is nested too deeply");
    try {
      return f();
    } finally {
      this.depth--;
    }
  }
  private name(): string {
    const t = this.cur;
    if (t.k !== "name") this.fail("expected a name");
    const refused = Object.hasOwn(REFUSED_WORDS, t.s) ? REFUSED_WORDS[t.s] : undefined;
    if (refused !== undefined) this.fail(refused);
    this.i++;
    return t.s;
  }
  private endStatement(): void {
    if (this.eat(";") || this.is("}") || this.cur.k === "eof" || this.cur.nl) return;
    this.fail("expected a line break or ;");
  }

  program(): Stmt[] {
    const out: Stmt[] = [];
    while (this.cur.k !== "eof") out.push(...this.statement());
    return out;
  }
  /** One expression that must use up every token (a template hole). */
  only(): Expr {
    const e = this.expr();
    if (this.cur.k !== "eof") this.fail("unexpected code in a template string");
    return e;
  }

  private block(): Stmt[] {
    this.expect("{");
    const out: Stmt[] = [];
    while (!this.is("}")) {
      if (this.cur.k === "eof") this.fail('expected "}" before the end');
      out.push(...this.statement());
    }
    this.i++;
    return out;
  }
  private body(): Stmt[] {
    return this.is("{") ? this.block() : this.statement();
  }

  private statement(): Stmt[] {
    return this.nested(() => this.statementInner());
  }

  private statementInner(): Stmt[] {
    if (this.eat(";")) return [];
    if (this.is("{")) return [{ t: "block", body: this.block() }];
    if (this.is("let") || this.is("const")) {
      const out = this.declaration();
      this.endStatement();
      return out;
    }
    if (this.is("function") || (this.is("async") && this.peek().s === "function")) {
      this.eat("async");
      this.expect("function");
      const name = this.name();
      const fn: FunctionNode = { t: "fn", params: this.params(), body: this.block() };
      return [{ t: "let", pat: { t: "id", name }, init: fn, constant: true }];
    }
    if (this.eat("if")) {
      this.expect("(");
      const c = this.expr();
      this.expect(")");
      const a = this.body();
      const b = this.eat("else") ? this.body() : [];
      return [{ t: "if", c, a, b }];
    }
    if (this.eat("while")) {
      this.expect("(");
      const test = this.expr();
      this.expect(")");
      return [{ t: "loop", init: [], test, update: [], body: this.body() }];
    }
    if (this.eat("for")) return [this.forStatement()];
    if (this.eat("return")) {
      const bare =
        this.is(";") || this.is("}") || this.cur.k === "eof" || this.cur.nl;
      const e = bare ? null : this.expr();
      this.endStatement();
      return [{ t: "ret", e }];
    }
    if (this.is("break") || this.is("continue")) {
      const t = this.cur.s as "break" | "continue";
      this.i++;
      this.endStatement();
      return [{ t }];
    }
    if (this.eat("throw")) {
      const e = this.expr();
      this.endStatement();
      return [{ t: "throw", e }];
    }
    if (this.eat("try")) {
      const body = this.block();
      let param: Pattern | null = null;
      let handler: Stmt[] = [];
      let caught = false;
      if (this.eat("catch")) {
        caught = true;
        if (this.eat("(")) {
          param = this.pattern();
          this.expect(")");
        }
        handler = this.block();
      }
      const fin = this.eat("finally") ? this.block() : [];
      if (!caught) this.fail("try needs a catch");
      return [{ t: "try", body, param, handler, fin }];
    }
    const s = this.simple();
    this.endStatement();
    return [s];
  }

  private declaration(): Stmt[] {
    const constant = this.cur.s === "const";
    this.i++;
    const out: Stmt[] = [];
    do {
      const pat = this.pattern(false);
      const init: Expr = this.eat("=") ? this.expr() : { t: "lit", v: undefined };
      out.push({ t: "let", pat, init, constant });
    } while (this.eat(","));
    return out;
  }

  private forStatement(): Stmt {
    this.eat("await");
    this.expect("(");
    const start = this.i;
    if (this.eat("const") || this.eat("let")) {
      const pat = this.pattern(false);
      if (this.eat("of")) {
        const iter = this.expr();
        this.expect(")");
        return { t: "forof", pat, iter, body: this.body() };
      }
      if (this.is("in")) this.fail("for...in is not available; use for...of Object.keys(...)");
    }
    this.i = start;
    const init = this.is(";")
      ? []
      : this.is("let") || this.is("const")
        ? this.declaration()
        : [this.simple()];
    this.expect(";");
    const test = this.is(";") ? null : this.expr();
    this.expect(";");
    const update = this.is(")") ? [] : [this.simple()];
    this.expect(")");
    return { t: "loop", init, test, update, body: this.body() };
  }

  /** An assignment, an increment or an expression. */
  private simple(): Stmt {
    if (this.is("++") || this.is("--")) {
      const op = this.cur.s === "++" ? "+" : "-";
      this.i++;
      return this.assignTo(this.unary(), op, { t: "lit", v: 1 });
    }
    const e = this.expr();
    if (this.is("++") || this.is("--")) {
      const op = this.cur.s === "++" ? "+" : "-";
      this.i++;
      return this.assignTo(e, op, { t: "lit", v: 1 });
    }
    if (this.cur.k === "punct" && ASSIGN.has(this.cur.s)) {
      const op = this.cur.s.slice(0, -1);
      this.i++;
      return this.assignTo(e, op, this.expr());
    }
    // list.push(x) changes the variable, so it is an assignment here.
    if (
      e.t === "call" && e.f.t === "mem" && e.f.p.t === "lit" &&
      e.f.p.v === "push" && !e.opt && e.f.o.t !== "call"
    ) {
      return this.assignTo(e.f.o, "push", {
        t: "arr",
        items: e.args,
      });
    }
    return { t: "expr", e };
  }

  private assignTo(target: Expr, op: string, e: Expr): Stmt {
    const path: Expr[] = [];
    let at = target;
    while (at.t === "mem" && !at.opt) {
      path.unshift(at.p);
      at = at.o;
    }
    if (at.t !== "var") this.fail("only a variable or a part of one can be assigned");
    return { t: "assign", root: at.name, path, op, e };
  }

  private pattern(allowDefault = true): Pattern {
    return this.nested(() => {
      let pat: Pattern;
      if (this.eat("{")) {
        const props: { key: string; pat: Pattern }[] = [];
        while (!this.eat("}")) {
          if (this.is("...")) this.fail("rest patterns are not available");
          const key = this.cur.k === "str" ? (this.tokens[this.i++]?.s ?? "") : this.name();
          const inner: Pattern = this.eat(":") ? this.pattern() : { t: "id", name: key };
          if (inner.t === "id" && inner.def === undefined && this.eat("="))
            inner.def = this.expr();
          props.push({ key, pat: inner });
          if (!this.is("}")) this.expect(",");
        }
        pat = { t: "objpat", props };
      } else if (this.eat("[")) {
        const items: (Pattern | null)[] = [];
        while (!this.eat("]")) {
          if (this.eat(",")) {
            items.push(null);
            continue;
          }
          if (this.is("...")) this.fail("rest patterns are not available");
          items.push(this.pattern());
          if (!this.is("]")) this.expect(",");
        }
        pat = { t: "arrpat", items };
      } else pat = { t: "id", name: this.name() };
      if (allowDefault && this.eat("=")) pat.def = this.expr();
      return pat;
    });
  }

  private params(): Pattern[] {
    this.expect("(");
    const out: Pattern[] = [];
    while (!this.eat(")")) {
      out.push(this.pattern());
      if (!this.is(")")) this.expect(",");
    }
    return out;
  }

  /** Whether an arrow function starts here. */
  private atArrow(): boolean {
    let j = this.i;
    if (this.is("async") && !this.peek().nl) j++;
    const t = this.tokens[j] as Token;
    if (t.k === "name") return this.tokens[j + 1]?.s === "=>" && this.tokens[j + 1]?.k === "punct";
    if (t.k !== "punct" || t.s !== "(") return false;
    let depth = 0;
    for (; j < this.tokens.length; j++) {
      const at = this.tokens[j] as Token;
      if (at.k !== "punct") continue;
      if ("([{".includes(at.s)) depth++;
      else if (")]}".includes(at.s) && --depth === 0) {
        const next = this.tokens[j + 1];
        return next?.k === "punct" && next.s === "=>";
      }
    }
    return false;
  }

  expr(): Expr {
    return this.nested(() => {
      if (this.is("function") || (this.is("async") && this.peek().s === "function"))
        this.fail("use an arrow function");
      if (this.atArrow()) {
        this.eat("async");
        const params = this.is("(")
          ? this.params()
          : [{ t: "id", name: this.name() } as Pattern];
        this.expect("=>");
        return {
          t: "fn",
          params,
          body: this.is("{") ? this.block() : this.expr(),
        };
      }
      const c = this.binary(0);
      if (!this.eat("?")) return c;
      const a = this.expr();
      this.expect(":");
      return { t: "cond", c, a, b: this.expr() };
    });
  }

  private binary(min: number): Expr {
    let l = this.unary();
    for (;;) {
      const op = this.cur.s;
      const level = this.cur.k === "punct" ? BINARY[op] : undefined;
      if (level === undefined || level <= min) {
        if (this.is("in") || this.is("instanceof"))
          this.fail(REFUSED_WORDS[this.cur.s] ?? "not available");
        return l;
      }
      this.i++;
      const r = this.binary(op === "**" ? level - 1 : level);
      l = ["??", "||", "&&"].includes(op)
        ? { t: "log", op, l, r }
        : { t: "bin", op, l, r };
    }
  }

  private unary(): Expr {
    return this.nested(() => {
      if (this.cur.k === "punct" && ["!", "-", "+"].includes(this.cur.s)) {
        const op = this.cur.s;
        this.i++;
        const e = this.unary();
        // A negative number is a literal, not a calculation.
        return op === "-" && e.t === "lit" && typeof e.v === "number"
          ? { t: "lit", v: -e.v }
          : { t: "un", op, e };
      }
      if (this.eat("typeof")) return { t: "un", op: "typeof", e: this.unary() };
      // Calls run one after the other, so there is nothing left to wait for.
      if (this.is("await") && this.peek().s !== "=>") {
        this.i++;
        return this.unary();
      }
      return this.postfix();
    });
  }

  private args(): { spread: boolean; e: Expr }[] {
    const out: { spread: boolean; e: Expr }[] = [];
    while (!this.eat(")")) {
      const spread = this.eat("...");
      out.push({ spread, e: this.expr() });
      if (!this.is(")")) this.expect(",");
    }
    return out;
  }

  private postfix(): Expr {
    let e = this.primary();
    for (;;) {
      if (this.eat("?.")) {
        if (this.eat("(")) e = { t: "call", f: e, args: this.args(), opt: true };
        else if (this.eat("[")) {
          e = { t: "mem", o: e, p: this.expr(), opt: true };
          this.expect("]");
        } else e = { t: "mem", o: e, p: this.property(), opt: true };
      } else if (this.eat(".")) {
        e = { t: "mem", o: e, p: this.property(), opt: false };
      } else if (this.eat("[")) {
        e = { t: "mem", o: e, p: this.expr(), opt: false };
        this.expect("]");
      } else if (this.is("(")) {
        this.i++;
        e = { t: "call", f: e, args: this.args(), opt: false };
      } else if (this.cur.k === "tpl" && !this.cur.nl) {
        this.fail("tagged templates are not available");
      } else return e;
    }
  }

  private property(): Expr {
    if (this.cur.k !== "name") this.fail("expected a property name");
    const v = this.cur.s;
    this.i++;
    return { t: "lit", v };
  }

  private primary(): Expr {
    const t = this.cur;
    if (t.k === "num") {
      this.i++;
      return { t: "lit", v: t.num };
    }
    if (t.k === "str") {
      this.i++;
      return { t: "lit", v: t.s };
    }
    if (t.k === "tpl") {
      this.i++;
      return {
        t: "tpl",
        quasis: t.quasis ?? [],
        exprs: (t.exprs ?? []).map((tokens) => new Parser(tokens).only()),
      };
    }
    if (this.eat("(")) {
      const e = this.expr();
      this.expect(")");
      return e;
    }
    if (this.eat("[")) {
      const items: { spread: boolean; e: Expr }[] = [];
      while (!this.eat("]")) {
        const spread = this.eat("...");
        items.push({ spread, e: this.expr() });
        if (!this.is("]")) this.expect(",");
      }
      return { t: "arr", items };
    }
    if (this.eat("{")) return this.object();
    if (this.eat("new")) {
      const name = this.name();
      if (name !== "Error" && name !== "Set")
        this.fail(`new ${name} is not available`);
      const args = this.eat("(") ? this.args().map((a) => a.e) : [];
      return { t: "new", name, args };
    }
    if (t.k === "name") {
      const literals: Record<string, boolean | null | undefined> = {
        true: true, false: false, null: null, undefined: undefined,
      };
      if (Object.hasOwn(literals, t.s)) {
        this.i++;
        return { t: "lit", v: literals[t.s] };
      }
      return { t: "var", name: this.name() };
    }
    return this.fail(t.k === "eof" ? "the program ends too early" : `unexpected "${t.s}"`);
  }

  private object(): Expr {
    const props: { key: Expr | null; e: Expr }[] = [];
    while (!this.eat("}")) {
      if (this.eat("...")) props.push({ key: null, e: this.expr() });
      else if (this.eat("[")) {
        const key = this.expr();
        this.expect("]");
        this.expect(":");
        props.push({ key, e: this.expr() });
      } else {
        const k = this.cur;
        if (k.k !== "name" && k.k !== "str" && k.k !== "num")
          this.fail("expected a property name");
        this.i++;
        const key: Expr = { t: "lit", v: k.k === "num" ? String(k.num) : k.s };
        if (this.eat(":")) props.push({ key, e: this.expr() });
        else if (k.k === "name" && (this.is(",") || this.is("}")))
          props.push({ key, e: { t: "var", name: k.s } });
        else this.fail("methods in objects are not available");
      }
      if (!this.is("}")) this.expect(",");
    }
    return { t: "obj", props };
  }
}

/** Parses a tool program. Throws {@link ProgramSyntaxError}. */
export function parseProgram(source: string): Stmt[] {
  return new Parser(tokenize(source)).program();
}
