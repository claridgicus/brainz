/**
 * Linear-time matching for type-schema `pattern`s (SPEC.md "Typed concept
 * schemas").
 *
 * A schema's `pattern` is written by any vault editor and run on every write
 * of a concept of that type, inside the Worker / Durable Object. JavaScript's
 * backtracking `RegExp` makes a pattern like `(a+)+$` take exponential time on
 * a short input, so patterns are never run with `RegExp.test`. Instead the
 * pattern is compiled to a small NFA program and run as a Pike VM: every input
 * position advances all live threads at once, so the work is bounded by
 * `input length × program size` whatever the pattern.
 *
 * Supported syntax (unicode mode, as `new RegExp(p, "u")`): literals, `.`,
 * escapes (`\d \w \s \D \W \S`, `\p{…}`, `\uXXXX`, `\u{…}`, `\xHH`, `\cX`,
 * `\t \n \r \f \v \0`, escaped syntax characters), character classes `[…]`,
 * groups `( )`, `(?: )`, `(?<name> )`, alternation `|`, anchors `^ $ \b \B`,
 * and the quantifiers `* + ? {n} {n,} {n,m}` (greedy or lazy: `test` only
 * asks whether there is a match, so laziness does not change the answer).
 * Refused: backreferences (`\1`, `\k<name>`) and lookarounds (`(?= (?! (?<=
 * (?<!`), which no linear-time matcher can run, and programs over
 * `MAX_PATTERN_PROGRAM` states, the final match state included (counted
 * repetition such as `(\d{100}){100}`).
 *
 * Linear is not cheap: a 1000-state program over a 32 KB value is ~65M steps
 * (well over half a second of CPU). So a caller can pass a step budget to
 * `measure`; a run that spends it stops and reports `exhausted`, and the
 * schema check fails closed (`MAX_PATTERN_STEPS` per concept write).
 *
 * Single-character atoms (a class, a class escape, `\p{…}`) are tested with a
 * tiny anchored `RegExp` of that atom alone, one code point at a time; such a
 * regex has no quantifier, so it cannot backtrack.
 *
 * Pure and dependency-free so it runs unchanged in Cloudflare Workers.
 */

/** Cap on compiled program states, the match state included (bounds per-character matching work). */
export const MAX_PATTERN_PROGRAM = 1_000;
/**
 * Matcher steps one concept write may spend on all its `pattern` checks
 * together (type-schema `validateConceptFields`). About 50 ms of CPU; a
 * simple pattern such as `^[a-z0-9-]+$` spends ~5 steps per character, so
 * only a large program over a long value reaches it.
 */
export const MAX_PATTERN_STEPS = 5_000_000;
/** How a cap refusal points at the keyword that bounds length without states. */
const LENGTH_HINT = "to limit a value's length, use maxLength instead of a counted quantifier";
/** Cap on a counted quantifier's bounds (`{n,m}`). */
const MAX_REPEAT = 1_000;
/**
 * Cap on compile steps (nodes visited while expanding). Bounds the compile
 * itself: a zero-width repetition such as `((){1000}){1000}` emits no states,
 * so the state cap alone would never stop it.
 */
const MAX_COMPILE_STEPS = 20_000;

/** Thrown by `compileSafePattern` for a pattern it refuses or can't parse. */
export class SafePatternError extends Error {
  override name = "SafePatternError";
}

type CharTest = (cp: number) => boolean;
type AssertKind = "bol" | "eol" | "word" | "nonword";

type Node =
  | { t: "empty" }
  | { t: "char"; test: CharTest }
  | { t: "assert"; kind: AssertKind }
  | { t: "cat"; items: Node[] }
  | { t: "alt"; items: Node[] }
  | { t: "rep"; node: Node; min: number; max: number };

type Inst =
  | { op: "char"; test: CharTest }
  | { op: "assert"; kind: AssertKind }
  | { op: "split"; x: number; y: number }
  | { op: "jmp"; x: number }
  | { op: "match" };

/** A compiled pattern: `test(s)` answers like `new RegExp(p, "u").test(s)`. */
export interface SafePattern {
  readonly source: string;
  /** Compiled program size, the match state included (at most `MAX_PATTERN_PROGRAM`). */
  readonly states: number;
  /** Unbudgeted: only for trusted callers (the schema check uses `measure`). */
  test(input: string): boolean;
  /**
   * `test`, also counting the matcher's work: one step per state visited and
   * per character test. Never more than `2 × states × (code points + 1)`.
   * With a `budget`, a run that goes over it stops within one input position
   * (at most `2 × states` steps past the budget) and returns `exhausted: true`
   * with `matched: false`: the answer is unknown, so callers fail closed.
   */
  measure(input: string, budget?: number): PatternRun;
}

/** One `measure` run: the answer, the work spent, and whether the budget ran out first. */
export interface PatternRun {
  matched: boolean;
  steps: number;
  exhausted: boolean;
}

const LINE_TERMINATORS = new Set([0x0a, 0x0d, 0x2028, 0x2029]);

function atomRegexTest(src: string): CharTest {
  let re: RegExp;
  try {
    re = new RegExp(`^(?:${src})$`, "u");
  } catch {
    throw new SafePatternError(`invalid atom ${src}`);
  }
  // ASCII answers are memoized in a fixed 128-entry table, so the common
  // case is a lookup. Other code points always run the (quantifier-free)
  // atom regex: a per-character cache there would grow with the input
  // (memory shared by every vault in the isolate), so there is none.
  const ascii = new Int8Array(128).fill(-1);
  return (cp) => {
    if (cp >= 128) return re.test(String.fromCodePoint(cp));
    const hit = ascii[cp]!;
    if (hit >= 0) return hit === 1;
    const ok = re.test(String.fromCodePoint(cp));
    ascii[cp] = ok ? 1 : 0;
    return ok;
  };
}

class Parser {
  #i = 0;
  readonly #s: string;
  constructor(s: string) {
    this.#s = s;
  }

  parse(): Node {
    const node = this.#alt();
    if (this.#i < this.#s.length) throw new SafePatternError(`unexpected "${this.#s[this.#i]}" at ${this.#i}`);
    return node;
  }

  #peek(): string | undefined {
    return this.#s[this.#i];
  }

  #alt(): Node {
    const items = [this.#cat()];
    while (this.#peek() === "|") {
      this.#i++;
      items.push(this.#cat());
    }
    return items.length === 1 ? items[0]! : { t: "alt", items };
  }

  #cat(): Node {
    const items: Node[] = [];
    for (;;) {
      const c = this.#peek();
      if (c === undefined || c === "|" || c === ")") break;
      const atom = this.#atom();
      items.push(this.#quantified(atom));
    }
    if (items.length === 0) return { t: "empty" };
    return items.length === 1 ? items[0]! : { t: "cat", items };
  }

  #quantified(atom: Node): Node {
    const c = this.#peek();
    let min: number;
    let max: number;
    if (c === "*") {
      min = 0;
      max = Infinity;
      this.#i++;
    } else if (c === "+") {
      min = 1;
      max = Infinity;
      this.#i++;
    } else if (c === "?") {
      min = 0;
      max = 1;
      this.#i++;
    } else if (c === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(this.#s.slice(this.#i));
      if (!m) throw new SafePatternError(`bad quantifier at ${this.#i}`);
      min = Number(m[1]);
      max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]);
      if (min > max) throw new SafePatternError("quantifier range out of order");
      if (min > MAX_REPEAT || (max !== Infinity && max > MAX_REPEAT)) {
        throw new SafePatternError(`a counted quantifier is capped at ${MAX_REPEAT}; ${LENGTH_HINT}`);
      }
      this.#i += m[0].length;
    } else {
      return atom;
    }
    if (this.#peek() === "?") this.#i++; // lazy: same answer for test()
    const next = this.#peek();
    if (next === "*" || next === "+" || next === "?" || next === "{") {
      throw new SafePatternError(`nothing to repeat at ${this.#i}`);
    }
    // A repeated zero-width node (an anchor, an empty group) holds or not
    // whatever the count: with min 0 it may always be skipped.
    if (atom.t === "assert" || atom.t === "empty") return min === 0 ? { t: "empty" } : atom;
    return { t: "rep", node: atom, min, max };
  }

  #atom(): Node {
    const s = this.#s;
    const c = s[this.#i]!;
    switch (c) {
      case "(":
        return this.#group();
      case "[":
        return this.#class();
      case "\\":
        return this.#escape();
      case ".":
        this.#i++;
        return { t: "char", test: (cp) => !LINE_TERMINATORS.has(cp) };
      case "^":
        this.#i++;
        return { t: "assert", kind: "bol" };
      case "$":
        this.#i++;
        return { t: "assert", kind: "eol" };
      case "*":
      case "+":
      case "?":
      case "{":
      case "}":
      case "]":
        throw new SafePatternError(`unexpected "${c}" at ${this.#i}`);
      default: {
        const cp = s.codePointAt(this.#i)!;
        this.#i += cp > 0xffff ? 2 : 1;
        return { t: "char", test: (x) => x === cp };
      }
    }
  }

  #group(): Node {
    const s = this.#s;
    this.#i++; // (
    if (s[this.#i] === "?") {
      const rest = s.slice(this.#i, this.#i + 3);
      if (rest.startsWith("?:")) {
        this.#i += 2;
      } else if (rest.startsWith("?=") || rest.startsWith("?!") || rest === "?<=" || rest === "?<!") {
        throw new SafePatternError("lookarounds are not supported in a schema pattern");
      } else if (rest.startsWith("?<")) {
        const m = /^\?<[^>]+>/.exec(s.slice(this.#i)); // validated by RegExp already
        if (!m) throw new SafePatternError(`bad group name at ${this.#i}`);
        this.#i += m[0].length;
      } else {
        throw new SafePatternError(`unsupported group syntax at ${this.#i}`);
      }
    }
    const inner = this.#alt();
    if (s[this.#i] !== ")") throw new SafePatternError("unterminated group");
    this.#i++;
    return inner;
  }

  #class(): Node {
    const s = this.#s;
    const start = this.#i;
    let j = this.#i + 1;
    if (s[j] === "^") j++;
    for (;;) {
      const ch = s[j];
      if (ch === undefined) throw new SafePatternError("unterminated character class");
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === "]") break;
      j++;
    }
    this.#i = j + 1;
    return { t: "char", test: atomRegexTest(s.slice(start, this.#i)) };
  }

  #escape(): Node {
    const s = this.#s;
    const start = this.#i;
    const c = s[this.#i + 1];
    if (c === undefined) throw new SafePatternError("pattern ends with a backslash");
    if (c >= "1" && c <= "9") throw new SafePatternError("backreferences are not supported in a schema pattern");
    if (c === "k") throw new SafePatternError("backreferences are not supported in a schema pattern");
    if (c === "b" || c === "B") {
      this.#i += 2;
      return { t: "assert", kind: c === "b" ? "word" : "nonword" };
    }
    let end = this.#i + 2;
    if (c === "p" || c === "P" || (c === "u" && s[end] === "{")) {
      const close = s.indexOf("}", end);
      if (close < 0) throw new SafePatternError(`unterminated escape at ${start}`);
      end = close + 1;
    } else if (c === "u") {
      end += 4;
      // `\uD83D\uDE00` is one escape (a surrogate pair) in unicode mode.
      const hi = parseInt(s.slice(this.#i + 2, end), 16);
      const lo = /^\\u([0-9a-fA-F]{4})/.exec(s.slice(end));
      if (hi >= 0xd800 && hi <= 0xdbff && lo) {
        const loCode = parseInt(lo[1]!, 16);
        if (loCode >= 0xdc00 && loCode <= 0xdfff) end += 6;
      }
    } else if (c === "x") {
      end += 2;
    } else if (c === "c") {
      end += 1;
    } else if (c.charCodeAt(0) >= 0xd800 && c.charCodeAt(0) <= 0xdbff) {
      end += 1; // identity escape of an astral char (refused by RegExp in u mode anyway)
    }
    this.#i = end;
    return { t: "char", test: atomRegexTest(s.slice(start, end)) };
  }
}

class Compiler {
  readonly prog: Inst[] = [];
  #steps = 0;

  #emit(inst: Inst): number {
    // One slot stays free for the final match state, so a compiled program
    // never exceeds MAX_PATTERN_PROGRAM states in all.
    if (this.prog.length >= MAX_PATTERN_PROGRAM - 1) {
      throw new SafePatternError(`pattern is too complex (over ${MAX_PATTERN_PROGRAM} states); ${LENGTH_HINT}`);
    }
    this.prog.push(inst);
    return this.prog.length - 1;
  }

  compile(node: Node): void {
    if (++this.#steps > MAX_COMPILE_STEPS) {
      throw new SafePatternError(`pattern is too complex (over ${MAX_COMPILE_STEPS} compile steps)`);
    }
    switch (node.t) {
      case "empty":
        return;
      case "char":
        this.#emit({ op: "char", test: node.test });
        return;
      case "assert":
        this.#emit({ op: "assert", kind: node.kind });
        return;
      case "cat":
        for (const n of node.items) this.compile(n);
        return;
      case "alt": {
        // split L1, next; L1: a; jmp end; next: split L2, … ; last
        const jumps: number[] = [];
        for (let k = 0; k < node.items.length - 1; k++) {
          const split = this.#emit({ op: "split", x: 0, y: 0 });
          (this.prog[split] as { x: number }).x = this.prog.length;
          this.compile(node.items[k]!);
          jumps.push(this.#emit({ op: "jmp", x: 0 }));
          (this.prog[split] as { y: number }).y = this.prog.length;
        }
        this.compile(node.items[node.items.length - 1]!);
        for (const j of jumps) (this.prog[j] as { x: number }).x = this.prog.length;
        return;
      }
      case "rep": {
        for (let k = 0; k < node.min; k++) this.compile(node.node);
        if (node.max === Infinity) {
          const split = this.#emit({ op: "split", x: 0, y: 0 });
          (this.prog[split] as { x: number }).x = this.prog.length;
          this.compile(node.node);
          this.#emit({ op: "jmp", x: split });
          (this.prog[split] as { y: number }).y = this.prog.length;
        } else {
          const splits: number[] = [];
          for (let k = node.min; k < node.max; k++) {
            const split = this.#emit({ op: "split", x: 0, y: 0 });
            (this.prog[split] as { x: number }).x = this.prog.length;
            splits.push(split);
            this.compile(node.node);
          }
          for (const sp of splits) (this.prog[sp] as { y: number }).y = this.prog.length;
        }
        return;
      }
    }
  }
}

function isWordChar(cp: number | undefined): boolean {
  if (cp === undefined) return false;
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp === 0x5f;
}

function run(prog: readonly Inst[], input: string, budget: number): PatternRun {
  let steps = 0;
  const cps = Array.from(input, (ch) => ch.codePointAt(0)!);
  const n = cps.length;
  const size = prog.length;
  let clist = new Int32Array(size);
  let nlist = new Int32Array(size);
  let ccount = 0;
  let ncount = 0;
  // Generation marks: a pc is on the list being built for step `gen` iff seen[pc] === gen.
  const seen = new Int32Array(size).fill(-1);
  const seenAtoms = new Map<CharTest, boolean>();
  const stack = new Int32Array(size + 1);
  let gen = 0;

  // Follow epsilon edges from `pc0` at input position `i`, adding char/match
  // states to `list`. Returns the new count; sets `matched` when a match
  // state is reachable.
  let matched = false;
  const add = (list: Int32Array, count: number, pc0: number, i: number): number => {
    let sp = 0;
    stack[sp++] = pc0;
    while (sp > 0) {
      const pc = stack[--sp]!;
      if (seen[pc] === gen) continue;
      seen[pc] = gen;
      steps++;
      const inst = prog[pc]!;
      switch (inst.op) {
        case "jmp":
          stack[sp++] = inst.x;
          break;
        case "split":
          stack[sp++] = inst.y;
          stack[sp++] = inst.x;
          break;
        case "assert": {
          let ok: boolean;
          if (inst.kind === "bol") ok = i === 0;
          else if (inst.kind === "eol") ok = i === n;
          else {
            const boundary = isWordChar(cps[i - 1]) !== isWordChar(cps[i]);
            ok = inst.kind === "word" ? boundary : !boundary;
          }
          if (ok) stack[sp++] = pc + 1;
          break;
        }
        case "match":
          matched = true;
          break;
        case "char":
          list[count++] = pc;
          break;
      }
    }
    return count;
  };

  for (let i = 0; i <= n; i++) {
    // Checked once per position: a position costs at most 2 × size steps.
    if (steps > budget) return { matched: false, steps, exhausted: true };
    // Unanchored search: a fresh thread starts at every position.
    ccount = add(clist, ccount, 0, i);
    if (matched) return { matched, steps, exhausted: false };
    if (i === n) break;
    gen++;
    ncount = 0;
    const cp = cps[i]!;
    // Every thread tests the same character, and a counted repeat shares one
    // atom: answer each distinct atom once per position (bounded by the
    // pattern's atoms, cleared every step).
    if (cp >= 128) seenAtoms.clear();
    for (let k = 0; k < ccount; k++) {
      const pc = clist[k]!;
      const inst = prog[pc] as { op: "char"; test: CharTest };
      steps++;
      let ok: boolean | undefined;
      if (cp < 128) ok = inst.test(cp);
      else {
        ok = seenAtoms.get(inst.test);
        if (ok === undefined) {
          ok = inst.test(cp);
          seenAtoms.set(inst.test, ok);
        }
      }
      if (ok) {
        ncount = add(nlist, ncount, pc + 1, i + 1);
        if (matched) return { matched, steps, exhausted: false };
      }
    }
    [clist, nlist] = [nlist, clist];
    ccount = ncount;
  }
  return { matched: false, steps, exhausted: false };
}

/**
 * Compile a schema `pattern` for linear-time matching. Throws
 * `SafePatternError` for a pattern that isn't a valid unicode-mode regex, uses
 * a backreference or lookaround, or compiles to more than
 * `MAX_PATTERN_PROGRAM` states.
 */
export function compileSafePattern(source: string): SafePattern {
  try {
    new RegExp(source, "u");
  } catch {
    throw new SafePatternError("pattern is not a valid regular expression");
  }
  const ast = new Parser(source).parse();
  const compiler = new Compiler();
  compiler.compile(ast);
  compiler.prog.push({ op: "match" });
  const prog = compiler.prog;
  return {
    source,
    states: prog.length,
    test: (input) => run(prog, input, Infinity).matched,
    measure: (input, budget = Infinity) => run(prog, input, budget),
  };
}

const cache = new Map<string, SafePattern | SafePatternError>();
const CACHE_MAX = 256;

/** `compileSafePattern`, memoized (refusals too) for the per-write check. */
export function safePattern(source: string): SafePattern | SafePatternError {
  let hit = cache.get(source);
  if (hit === undefined) {
    try {
      hit = compileSafePattern(source);
    } catch (e) {
      hit = e instanceof SafePatternError ? e : new SafePatternError(String(e));
    }
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
    cache.set(source, hit);
  }
  return hit;
}
