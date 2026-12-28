// What a change does to tests and lint or test attributes, read deterministically for the gate (src/task/gate.ts): test
// paths, Rust tokens, and the attributes a patch's hunks add, remove or change.
export const TEST_PATH = /(^|\/)(tests?|benches)\/|(^|\/)tests?\.rs$|_tests?\.rs$|(^|\/)test_[^/]*\.rs$/;
type Code = { t: string; line: number }[];
const OPEN = new Set(["p:(", "p:[", "p:{"]), CLOSE = new Set(["p:)", "p:]", "p:}"]);

/** The index of the token that closes the bracket opened at `i`, or -1. */
function closing(code: readonly { t: string }[], i: number): number {
  let depth = 0;
  for (let j = i; j < code.length; j++) {
    if (OPEN.has(code[j]!.t)) depth++;
    else if (CLOSE.has(code[j]!.t) && --depth === 0) return j;
  }
  return -1;
}

const ident = (t: string | undefined): string | null => (t?.startsWith("i:") ? t.slice(2).replace(/^r#/, "") : null);

/** Pairs of punctuation characters that form one operator; written apart (`- >`) they are other tokens. Other neighbours (`=&`, `{ }`) may be respaced freely. */
const COMPOUND = new Set(["->", "=>", "==", "!=", "<=", ">=", "&&", "||", "<<", ">>", "+=", "-=", "*=", "/=", "%=", "^=", "&=", "|=", "..", "::", "..=", "...", "<<=", ">>="]);
const RUST_SPACE = /[ \t\n\r\v\f\u0085\u200e\u200f\u2028\u2029]/;
const IDENT = /[\p{L}\p{N}_]/u;
const CHAR_LIT = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|[^\n])|[^\\'\n])'/u;
const trimLines = (t: string) => t.split("\n").map((l) => l.trimEnd()).join("\n");

/**
 * Rust tokens of `src`, each with its start offset: identifiers and numbers, string, char and raw-string literals with their
 * exact text, comments as tokens (trailing spaces ignored), lifetimes, and single punctuation characters (marked when glued into
 * a two-character operator: `->` is not `- >`). Whitespace is the only thing not kept. null when a string or comment is not closed.
 */
function rustTokenSpans(src: string): { t: string; at: number }[] | null {
  const spans: { t: string; at: number }[] = [];
  let i = 0;
  // Every push happens at the token's start, before `i` moves past it.
  const out = { push: (t: string) => { spans.push({ t, at: i }); } };
  let lastPunctEnd = -1, run = "";
  const n = src.length;
  // Rust ignores a first-line shebang (`#!` not followed by `[`); it is one comment token here.
  if (src.startsWith("#!") && !/^#!\s*\[/.test(src)) {
    let e = src.indexOf("\n");
    if (e < 0) e = n;
    out.push(`c:${src.slice(0, e).trimEnd()}`);
    i = e;
  }
  while (i < n) {
    const ch = src[i]!;
    // Rust's whitespace is the Pattern_White_Space set; other spaces (NBSP) are not whitespace to rustc and stay as tokens.
    if (RUST_SPACE.test(ch)) { i++; continue; }
    if (src.startsWith("//", i)) {
      let e = src.indexOf("\n", i);
      if (e < 0) e = n;
      out.push(`c:${src.slice(i, e).trimEnd()}`);
      i = e;
      continue;
    }
    if (src.startsWith("/*", i)) {
      let depth = 0, j = i;
      for (; j < n; j++) {
        if (src.startsWith("/*", j)) { depth++; j++; }
        else if (src.startsWith("*/", j)) { depth--; j++; if (depth === 0) break; }
      }
      if (depth !== 0) return null;
      out.push(`C:${trimLines(src.slice(i, j + 1))}`);
      i = j + 1;
      continue;
    }
    const raw = /^(?:br|cr|r)(#*)"/.exec(src.slice(i, i + 260));
    if (raw) {
      const close = `"${raw[1]}`;
      const e = src.indexOf(close, i + raw[0].length);
      if (e < 0) return null;
      out.push(`s:${src.slice(i, e + close.length)}`);
      i = e + close.length;
      continue;
    }
    const pre = /^(?:b|c)?"/.exec(src.slice(i, i + 2));
    if (pre) {
      let j = i + pre[0].length;
      while (j < n && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      if (j >= n) return null;
      out.push(`s:${src.slice(i, j + 1)}`);
      i = j + 1;
      continue;
    }
    if (ch === "'" || (ch === "b" && src[i + 1] === "'")) {
      const at = ch === "b" ? i + 1 : i;
      const m = CHAR_LIT.exec(src.slice(at, at + 14));
      if (m) { out.push(`h:${src.slice(i, at + m[0].length)}`); i = at + m[0].length; continue; }
      if (ch === "'") {
        let j = i + 1;
        while (j < n && IDENT.test(src[j]!)) j++;
        if (j > i + 1) { out.push(`l:${src.slice(i + 1, j)}`); i = j; continue; }
      }
    }
    // A raw identifier is one token; `r #x` is not it. A number with a fraction is one token; `1. 0` is not.
    const rawId = /^r#[\p{L}_][\p{L}\p{N}_]*/u.exec(src.slice(i, i + 80));
    if (rawId && !/[\p{L}\p{N}_]/u.test(src[i - 1] ?? " ")) { out.push(`i:${rawId[0]}`); i += rawId[0].length; continue; }
    const num = /^\d[\d_]*\.\d[\w]*/.exec(src.slice(i, i + 80));
    if (num && !/[\p{L}\p{N}_]/u.test(src[i - 1] ?? " ")) { out.push(`i:${num[0]}`); i += num[0].length; continue; }
    if (IDENT.test(ch)) {
      let j = i;
      while (j < n && IDENT.test(src[j]!)) j++;
      out.push(`i:${src.slice(i, j)}`);
      i = j;
      continue;
    }
    const glued = lastPunctEnd === i && (COMPOUND.has(run.slice(-1) + ch) || COMPOUND.has(run.slice(-2) + ch));
    out.push(`${glued ? "~" : "p:"}${ch}`);
    run = lastPunctEnd === i ? run.slice(-1) + ch : ch;
    lastPunctEnd = i + 1;
    i++;
  }
  return spans;
}

/** One line of a hunk side: its text, whether the change made it (added on the new side, removed on the old), its file line. */
type SideLine = { text: string; changed: boolean; line: number };
/**
 * An attribute on one side of a hunk: `line` is the file line of its `#`, `fn` the function and `mod` the module it sits on when
 * the hunk shows it, `body` its tokens, `lints` the lint paths an `allow(...)` or `expect(...)` inside it names.
 */
type HunkAttr = {
  name: string; last: string; idents: Set<string>; inner: boolean; changed: boolean; line: number; text: string; fn: string | null; mod: string | null;
  body: string; lints: string[];
};

/** The two sides of each hunk of one file's patch (hunk bodies only; file headers are skipped). */
function hunkSides(patch: string): { old: SideLine[]; now: SideLine[] }[] {
  const out: { old: SideLine[]; now: SideLine[] }[] = [];
  let cur: { old: SideLine[]; now: SideLine[] } | null = null, old = 0, now = 0;
  for (const l of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { cur = { old: [], now: [] }; out.push(cur); old = Number(h[1]); now = Number(h[2]); continue; }
    if (!cur || l.startsWith("\\")) continue;
    if (l.startsWith("diff --git ")) { cur = null; continue; }
    const text = l.slice(1);
    if (l.startsWith("-")) cur.old.push({ text, changed: true, line: old++ });
    else if (l.startsWith("+")) cur.now.push({ text, changed: true, line: now++ });
    else { cur.old.push({ text, changed: false, line: old++ }); cur.now.push({ text, changed: false, line: now++ }); }
  }
  return out;
}

/**
 * The code tokens of a hunk side, each with the index of its side line. A side is a fragment of the file, so it may start inside a
 * string or comment; then each line is read alone, and an attribute split over lines is not seen there.
 */
function sideTokens(lines: SideLine[]): Code {
  const keep = (t: string) => !t.startsWith("c:") && !t.startsWith("C:");
  const text = lines.map((l) => l.text).join("\n");
  const spans = rustTokenSpans(text);
  if (!spans) return lines.flatMap((l, k) => (rustTokenSpans(l.text) ?? []).filter((x) => keep(x.t)).map((x) => ({ t: x.t, line: k })));
  const starts = [0];
  for (const l of lines) starts.push(starts[starts.length - 1]! + l.text.length + 1);
  let k = 0;
  return spans.filter((x) => keep(x.t)).map((x) => { while (starts[k + 1]! <= x.at) k++; return { t: x.t, line: k }; });
}

/** The attributes of a hunk side, an attribute the side cuts off running to the side's end. */
function sideAttrs(lines: SideLine[]): HunkAttr[] {
  const code = sideTokens(lines);
  const out: HunkAttr[] = [];
  /** The index past the attribute whose `#` is at `i`, or -1 when `i` starts none. */
  const past = (i: number): number => {
    const open = code[i + 1]?.t === "p:!" ? i + 2 : i + 1;
    if (code[i]?.t !== "p:#" || code[open]?.t !== "p:[") return -1;
    const close = closing(code, open);
    return close < 0 ? code.length : close + 1;
  };
  for (let i = 0; i < code.length; i++) {
    const end = past(i);
    if (end < 0) continue;
    const body = code.slice(code[i + 1]!.t === "p:!" ? i + 3 : i + 2, code[end - 1]!.t === "p:]" ? end - 1 : end);
    const name = ident(body[0]?.t) ?? "";
    let last = name;
    for (let k = 1; body[k]?.t === "p::" && body[k + 1]?.t === "~:"; k += 3) last = ident(body[k + 2]?.t) ?? last;
    const inner = code[i + 1]!.t === "p:!";
    let fn: string | null = null, mod: string | null = null;
    for (let j = end; !inner && j < code.length; j++) {
      const t = code[j]!.t;
      const skip = past(j);
      if (skip >= 0) { j = skip - 1; continue; }
      if (ident(t) === "fn") { fn = ident(code[j + 1]?.t); break; }
      if (ident(t) === "mod") { mod = ident(code[j + 1]?.t); break; }
      if (t === "p:;" || t === "p:{" || t === "p:}") break;
    }
    const from = code[i]!.line, to = code[Math.min(end, code.length) - 1]!.line;
    out.push({
      name, last, idents: new Set(body.flatMap((x) => ident(x.t) ?? [])), inner, fn, mod, body: body.map((x) => x.t).join(" "), lints: lintPaths(body),
      changed: lines.slice(from, to + 1).some((l) => l.changed), line: lines[from]!.line, text: lines[from]!.text.trim().slice(0, 160),
    });
  }
  return out;
}

/** The lint paths (`dead_code`, `clippy::too_many_arguments`) inside every `allow(...)` and `expect(...)` of an attribute body; a `reason = "..."` is not one. */
function lintPaths(body: Code): string[] {
  const out: string[] = [];
  for (let i = 0; i < body.length; i++) {
    const w = ident(body[i]!.t);
    if ((w !== "allow" && w !== "expect") || body[i + 1]?.t !== "p:(") continue;
    const close = closing(body, i + 1);
    const inside = body.slice(i + 2, close < 0 ? body.length : close);
    let path: string[] = [];
    const flush = (k: number) => { if (path.length && inside[k]?.t !== "p:=") out.push(path.join("::")); path = []; };
    for (let k = 0; k < inside.length; k++) {
      const t = inside[k]!.t, id = ident(t);
      if (id !== null) path.push(id);
      else if (t === "p::" && inside[k + 1]?.t === "~:") k++;
      else if (t === "p:,") flush(k);
      else if (t === "p:=") { path = []; while (k + 1 < inside.length && inside[k + 1]!.t !== "p:,") k++; }
    }
    flush(inside.length);
    if (close >= 0) i = close;
  }
  return out;
}

/** What a change does to one Rust file's lint and test attributes, read from the patch's own hunks. */
export type RustAttrChange = {
  /** Attributes on changed lines that switch a lint off: `allow`, `expect`, or a `cfg_attr` that holds one; `lints` are the lints it names. */
  silencing: { line: number; text: string; lints: string[] }[];
  /** `ignore` attributes, or `cfg_attr`s that hold one, on changed lines, with the test function they sit on when the hunk shows it. */
  ignored: { line: number; test: string | null }[];
  /** The test functions (under an attribute whose last segment is `test`) the hunks show before and after the change. */
  testsBefore: string[];
  testsAfter: string[];
  /** The test modules (a `mod` under `cfg(test)`, or named like a test module) the hunks show before and after the change. */
  testModsBefore: string[];
  testModsAfter: string[];
  /**
   * Configuration attributes on test code that the change alters: a `cfg` with `test` the change removes or rewrites, and a `cfg`
   * (or a `cfg_attr` holding one) it adds on a test function or test module, or, in a test file, at the file's top. `target` is
   * the test function or `mod <name>` it guards when the hunk shows it.
   */
  testCfg: { line: number; text: string; target: string | null }[];
};

const silences = (a: HunkAttr): boolean => a.name === "allow" || a.name === "expect" || (a.name === "cfg_attr" && (a.idents.has("allow") || a.idents.has("expect")));
const ignores = (a: HunkAttr): boolean => a.name === "ignore" || (a.name === "cfg_attr" && a.idents.has("ignore"));
const gates = (a: HunkAttr): boolean => a.name === "cfg" || (a.name === "cfg_attr" && a.idents.has("cfg"));
const testCfg = (a: HunkAttr): boolean => a.name === "cfg" && a.idents.has("test");
/** Names a module holding tests usually has: `tests`, `test`, `foo_tests`, `test_foo`. */
const TEST_MOD = /^tests?$|_tests?$|^tests?_/;

/** The modules a hunk side declares (`mod x;` or `mod x {`), with whether a `cfg(test)` attribute guards them on that side. */
function sideMods(lines: SideLine[], attrs: HunkAttr[]): { name: string; test: boolean }[] {
  const code = sideTokens(lines);
  const out: { name: string; test: boolean }[] = [];
  for (let i = 0; i + 2 < code.length; i++) {
    if (ident(code[i]!.t) !== "mod") continue;
    const name = ident(code[i + 1]!.t);
    if (name === null || (code[i + 2]!.t !== "p:;" && code[i + 2]!.t !== "p:{")) continue;
    out.push({ name, test: TEST_MOD.test(name) || attrs.some((a) => a.mod === name && testCfg(a) && !a.idents.has("not")) });
  }
  return out;
}

/**
 * The lint and test attributes a change to a Rust file adds, and the tests and test modules its hunks show on each side. Read on
 * tokens, so a split or commented attribute counts as written; a test that loses its attribute, or its function, is in
 * `testsBefore` only. `testFile`: the file is a test file (TEST_PATH), so a configuration attribute added at its top switches its tests off.
 */
export function rustAttrChange(patch: string, o: { testFile?: boolean } = {}): RustAttrChange {
  const out: RustAttrChange = { silencing: [], ignored: [], testsBefore: [], testsAfter: [], testModsBefore: [], testModsAfter: [], testCfg: [] };
  for (const h of hunkSides(patch)) {
    const was = sideAttrs(h.old), is = sideAttrs(h.now);
    const wasMods = sideMods(h.old, was), isMods = sideMods(h.now, is);
    for (const a of was) if (a.last === "test" && a.fn) out.testsBefore.push(a.fn);
    for (const m of wasMods) if (m.test) out.testModsBefore.push(m.name);
    for (const m of isMods) if (m.test) out.testModsAfter.push(m.name);
    const tests = new Set(is.filter((a) => a.last === "test" && a.fn).map((a) => a.fn!));
    const mods = new Set(isMods.filter((m) => m.test).map((m) => m.name));
    const target = (a: HunkAttr): string | null => (a.fn ? a.fn : a.mod ? `mod ${a.mod}` : null);
    // A configuration attribute rewritten in place, or only moved, keeps its body: only bodies the other side lacks count.
    const left = new Map<string, number>();
    for (const a of is) if (a.changed && gates(a)) left.set(a.body, (left.get(a.body) ?? 0) + 1);
    const gone = new Map<string, number>();
    for (const a of was) if (a.changed && gates(a)) gone.set(a.body, (gone.get(a.body) ?? 0) + 1);
    for (const a of was) {
      if (!a.changed || !testCfg(a)) continue;
      const n = left.get(a.body) ?? 0;
      if (n > 0) { left.set(a.body, n - 1); continue; }
      out.testCfg.push({ line: a.line, text: a.text, target: target(a) });
    }
    for (const a of is) {
      if (a.last === "test" && a.fn) out.testsAfter.push(a.fn);
      if (!a.changed) continue;
      if (silences(a)) out.silencing.push({ line: a.line, text: a.text, lints: a.lints });
      if (ignores(a)) out.ignored.push({ line: a.line, test: a.fn });
      if (!gates(a)) continue;
      const n = gone.get(a.body) ?? 0;
      if (n > 0) { gone.set(a.body, n - 1); continue; }
      const onTest = (a.fn !== null && tests.has(a.fn)) || (a.mod !== null && mods.has(a.mod)) || (a.inner && !!o.testFile);
      // A test cfg rewritten in place is one change, named once by its old side.
      if (onTest && !out.testCfg.some((c) => c.target !== null && c.target === target(a))) out.testCfg.push({ line: a.line, text: a.text, target: target(a) });
    }
  }
  return out;
}

/** Whether an attribute's tokens name `cfg` or `cfg_attr` anywhere. */
const namesCfg = (attr: { t: string }[]): boolean => attr.some((x) => /^(cfg|cfg_attr)$/.test(ident(x.t) ?? ""));
const PAIR: Record<string, string> = { "p:)": "p:(", "p:]": "p:[", "p:}": "p:{" };

/**
 * How a conflict resolution leaves the modules, the test functions and the configuration attributes of one Rust file (mergedMods).
 * git puts an attribute line that both sides have once, or on one side of its markers, and a module or test both sides add twice,
 * so what the resolution does is told by the file it leaves, not by the lines it changes.
 */
export type MergedMods = {
  /**
   * Every declaration of a module of this name is as the merge of both sides has it: none missing, none back, each under its
   * attributes. Null: neither side nor the resolution declares one.
   */
  mod: (name: string) => boolean | null;
  /**
   * Every test function of this name is as the merge of both sides has it, as `mod` judges modules, by where it is, its name and its
   * attributes, not its body; or, of a test both sides replaced, the other side's replacement is there instead. A side's tests missing
   * at one replaced place are excused only as many as the merge base's tests both sides took out there, and as the other side's new
   * tests there; when more are missing, none is. Null: neither side nor the resolution has one.
   */
  test: (name: string) => boolean | null;
  /** Everything a configuration attribute decides on is so, and a target module (`mod <name>`) has the same attributes wherever the file declares it. */
  cfg: (target: string | null) => boolean;
  /** The modules that have configuration attributes neither side has them under, or have lost theirs. */
  misplaced: string[];
  /**
   * The test functions the resolution leaves with an empty body where a side has it with a body, unless a side emptied it (has it
   * empty where the merge base had a body): a side that only kept an empty merge-base test, or added an empty one that the other
   * side added with a body, did not.
   */
  emptied: string[];
};

/** Whether an outer attribute's tokens (`#`, `[`, ..., `]`) mark a test function: its path's last segment is `test`, as rustAttrChange reads it. */
function marksTest(attr: { t: string }[]): boolean {
  let last = ident(attr[2]?.t);
  for (let k = 3; attr[k]?.t === "p::" && attr[k + 1]?.t === "~:"; k += 3) last = ident(attr[k + 2]?.t) ?? last;
  return last === "test";
}

/**
 * Reads a resolved Rust file (`now`) against both sides and their merge base. The merge has of a thing what the side that changed it
 * has, and what both sides made the same. Compared are:
 * - each module declaration, by where it is, its name and its configuration and path attributes; not by its content, which both sides
 *   may have changed;
 * - what else has a configuration attribute, with all that opens the blocks around it: by its name where the file has that name once
 *   there, else by its whole text (`match` arms of one pattern, two versions of one function);
 * - the names that are not under an attribute though the file has them under one too, and the other way round, so that no code moves
 *   under an attribute or out of one: none is there more often than the merge has it;
 * - each test function, by where it is, its name and its outer attributes, not its body.
 * Where a declaration is counts only the configuration attributes around it, not the other inner attributes (`#![allow(...)]`) a side
 * adds to the file or a module.
 * A file that does not lex or a bracket that does not match tells nothing, so nothing is as merged.
 */
export function mergedMods(now: string, ours: string, theirs: string, fork: string): MergedMods {
  // A token, and a pair of earlier ids, has one id over all four files: equal ids are equal token sequences.
  const ids = new Map<string | number, number>();
  const id = (key: string | number): number => { const had = ids.get(key) ?? ids.size + 1; if (had > ids.size) ids.set(key, had); return had; };
  const pair = (a: number, b: number): number => id(a * 2 ** 26 + b);
  const chain = (tokens: { t: string }[]): number => tokens.reduce((n, x) => pair(n, id(x.t)), 0);
  type Counts = Map<number, number>;
  const count = (m: Counts | undefined, key: number): number => m?.get(key) ?? 0;
  const add = (m: Counts, key: number): void => { m.set(key, count(m, key) + 1); };
  const inner = <K>(m: Map<K, Counts>, key: K): Counts => m.get(key) ?? m.set(key, new Map()).get(key)!;

  const read = (src: string) => {
    const spans = rustTokenSpans(src);
    if (!spans) return null;
    const code = spans.filter((x) => !/^c:/i.test(x.t));
    /** Module declarations by name, and of those with a configuration attribute the ids; the configuration attributes by name. */
    const mods = new Map<string, Counts>(), cfgMods = new Set<number>(), modCfgs = new Map<string, Counts>();
    /** What has a configuration attribute, by place and name: the ids with the attributes, and those of the whole text. */
    const heads = new Map<number, Counts>(), texts = new Map<number, Counts>(), nameless = new Set<number>();
    /** The names at each place; the names with and without an attribute of their own; the items by name and the attributes they are under. */
    const named: Counts = new Map(), bare: Counts = new Map(), guarded = new Set<number>(), under = new Map<number, Counts>();
    /** The test functions in file order: where each is, its key (place, name, outer attributes), and whether its body is empty. */
    const tests: TestDecl[] = [];
    /** The test function whose `fn` is at `i`, at `place` under the outer attributes `attrs`. */
    const testAt = (i: number, name: string, place: number, attrs: number): TestDecl => {
      let j = i + 2;
      while (j < code.length && code[j]!.t !== "p:{" && code[j]!.t !== "p:;") j = OPEN.has(code[j]!.t) ? (closing(code, j) + 1 || code.length) : j + 1;
      return { name, place, key: pair(place, pair(id(`fn ${name}`), attrs)), empty: code[j]?.t === "p:{" && code[j + 1]?.t === "p:}" };
    };
    /** The last token of the attribute at `i`, or -1. */
    const attrEnd = (i: number): number => {
      const at = code[i + 1]?.t === "p:!" ? i + 2 : i + 1;
      return code[i]?.t === "p:#" && code[at]?.t === "p:[" ? closing(code, at) : -1;
    };
    /** The module declaration that starts at `start`, attributes first, up to its `;` or into its body, past the attributes at the top of that. */
    const modAt = (start: number): { name: string; end: number; opens: boolean; cfg: number; head: number } | null => {
      let i = start, cfg = 0, own = 0;
      const attrs = (top: boolean): void => {
        for (let end = attrEnd(i); end >= 0 && (code[i + 1]!.t === "p:!") === top; i = end + 1, end = attrEnd(i)) {
          const attr = code.slice(i, end + 1).filter((x) => x.t !== "p:!"), a = chain(attr), isCfg = namesCfg(attr);
          if (isCfg) cfg = pair(cfg, a);
          if (isCfg || attr[2]?.t === "i:path") own = pair(own, a);
        }
      };
      attrs(false);
      if (code[i]?.t === "i:pub") i = code[i + 1]?.t === "p:(" ? closing(code, i + 1) + 1 : i + 1;
      const name = ident(code[i + 1]?.t), after = code[i + 2]?.t, opens = after === "p:{";
      if (code[i]?.t !== "i:mod" || name === null || (after !== "p:;" && !opens)) return null;
      i += 3;
      if (opens) attrs(true);
      return { name, end: i - 1, opens, cfg, head: pair(id(`mod ${name}`), own) };
    };
    /**
     * An open bracket: what is around its content, the configuration attributes that is under, whether it holds items; the statement
     * being read, its configuration attributes, its first name, what kind of item it is, and the statements before it; its leading
     * name (null once ended), and whether that has an attribute.
     */
    const block = (open: string, around: number, ctx: number, items: boolean, macro: boolean) =>
      ({ open, around, ctx, items, macro, seg: 0, all: 0, cfg: 0, first: 0, kind: null as "code" | "items" | null, name: 0 as number | null, guard: false, attrs: 0, test: false });
    /** What a statement's end leaves of its outer attributes. */
    const noAttrs = { attrs: 0, test: false };
    const open = [block("", 0, 0, true, false)];
    for (let i = 0; i <= code.length; i++) {
      const b = open[open.length - 1]!, up = open[open.length - 2], t = code[i]?.t ?? "", attr = attrEnd(i);
      if (open.length > 256 || ids.size > 2 ** 23) return null;
      const endName = (): void => {
        if (b.name) {
          add(named, pair(b.around, b.name));
          if (b.guard) guarded.add(b.name);
          else add(bare, b.name);
          if (b.items && b.kind) add(inner(under, b.name), b.cfg ? pair(b.ctx, b.cfg) : b.ctx);
          b.first ||= b.name;
        }
        b.name = null;
      };
      const endSeg = (x: typeof b): void => {
        if (x.cfg) {
          const place = pair(x.around, x.first);
          add(inner(heads, place), x.cfg);
          add(inner(texts, place), x.seg);
          if (!x.first) nameless.add(place);
        }
        Object.assign(x, { all: pair(x.all, x.seg), seg: 0, cfg: 0, first: 0, kind: null, name: 0, guard: false, ...noAttrs });
      };
      const mod = b.items && !b.macro && !b.seg ? modAt(i) : null;
      if (mod) {
        const key = pair(b.around, mod.head);
        add(inner(mods, mod.name), key);
        if (mod.cfg) cfgMods.add(key);
        add(inner(modCfgs, mod.name), mod.cfg);
        i = mod.end;
        if (mod.opens) open.push(block("p:{", key, mod.cfg ? pair(b.ctx, mod.cfg) : b.ctx, true, false));
      } else if (attr >= 0) {
        const tokens = code.slice(i, attr + 1), a = chain(tokens), cfg = namesCfg(tokens);
        i = attr;
        if (tokens[1]!.t !== "p:!") Object.assign(b, { seg: pair(b.seg, a), attrs: pair(b.attrs, a), test: b.test || marksTest(tokens), ...(cfg && { cfg: pair(b.cfg, a), name: 0, guard: true }) });
        else {
          // Only a configuration attribute decides what the code after it is: a lint one, which a side may add to the whole file, does not move it.
          b.all = pair(b.all, a);
          if (!cfg) continue;
          Object.assign(b, { around: pair(b.around, a), ctx: pair(b.ctx, a) });
          if (up) up.cfg = pair(up.cfg, a);
          else add(inner(heads, 0), a);
        }
      } else if (OPEN.has(t)) {
        if (b.name || t === "p:{") endName();
        const macro = b.macro || code[i - 1]?.t === "p:!" || code[i - 2]?.t === "p:!";
        const ctx = b.cfg ? pair(b.ctx, b.cfg) : b.ctx;
        open.push(block(t, pair(pair(b.around, b.seg), id(t)), macro && !b.macro ? pair(ctx, id("macro")) : ctx, b.items && t === "p:{" && b.kind !== "code", macro));
      } else if (CLOSE.has(t) || !t) {
        if (b.name) endName();
        endSeg(b);
        if (!up || b.open !== PAIR[t]) { if (up || t) return null; break; }
        open.pop();
        up.seg = pair(up.seg, pair(id(t), b.all));
        if (t === "p:}") Object.assign(up, { kind: null, name: 0, guard: false, ...noAttrs });
        // In a macro's body, and before what goes on with it (`else`, a match guard, the `in` of a loop, an operator), a block does not end the statement.
        if (t === "p:}" && !up.macro && /^(p:#$|i:(?!(else|as|if|in|where)$))/.test(code[i + 1]?.t ?? "")) endSeg(up);
      } else {
        b.seg = pair(b.seg, id(t));
        if (t === "i:fn") {
          const name = ident(code[i + 1]?.t);
          if (b.test && name !== null) tests.push(testAt(i, name, b.around, b.attrs));
          Object.assign(b, noAttrs);
        }
        const next = t === "p:;" || t === "p:,";
        b.kind ??= /^i:(fn|struct|enum|union|const|static|type|macro_rules)$/.test(t) ? "code" : /^i:(impl|trait)$/.test(t) ? "items" : null;
        if (next || /^p:[=<>]$/.test(t) || (t === "p::" && code[i + 1]?.t !== "~:")) { if (b.name) endName(); }
        else if (b.name !== null && t !== "i:pub") b.name = pair(t === "i:fn" ? 0 : b.name, id(t));
        if (next) Object.assign(b, { kind: null, name: 0, guard: false, ...noAttrs });
        if (t === "p:;" && !b.macro) endSeg(b);
      }
    }
    return { mods, cfgMods, modCfgs, heads, texts, nameless, named, bare, guarded, under, tests };
  };

  const [n, o, t, f] = [now, ours, theirs, fork].map(read);
  if (!n || !o || !t || !f) return { mod: () => false, test: () => false, cfg: () => false, misplaced: [], emptied: [] };
  type Side = typeof n;
  const all = [n, o, t, f];
  const merged = (of: (s: Side) => number): boolean => (of(n) === of(o) && (of(t) === of(o) || of(t) === of(f))) || (of(n) === of(t) && of(o) === of(f));
  /** The most the merge can have of what both sides add. */
  const most = (of: (s: Side) => number): number => of(o) + of(t) - of(f);
  const keysOf = <T>(of: (s: Side) => Iterable<T> | undefined): Set<T> => new Set(all.flatMap((s) => [...of(s) ?? []]));
  const mergedAt = (of: (s: Side) => Counts | undefined, only: (key: number) => boolean = () => true): boolean =>
    [...keysOf((s) => of(s)?.keys())].every((key) => !only(key) || merged((s) => count(of(s), key)));
  const isCfg = (key: number): boolean => all.some((s) => s.cfgMods.has(key));
  /** Whether the resolution has something under `key` more often than the merge can, which has it under another key too. */
  const strays = (of: (s: Side) => Counts | undefined): boolean => [...of(n) ?? []].some(([key, k]) => k > most((s) => count(of(s), key))
    && [o, t, f].some((s) => [...of(s)?.keys() ?? []].some((other) => other !== key)));
  const kept = [...keysOf((s) => s.mods.keys())].every((name) => mergedAt((s) => s.mods.get(name), isCfg))
    && [...keysOf((s) => s.heads.keys())].every((place) => {
      const alone = all.every((s) => count(s.named, place) <= 1 && !s.nameless.has(place));
      return mergedAt((s) => (alone ? s.heads : s.texts).get(place));
    })
    && [...keysOf((s) => s.guarded)].every((name) => count(n.bare, name) <= most((s) => count(s.bare, name)))
    && ![...n.under.keys()].some((name) => strays((s) => s.under.get(name)));
  /** The keys of the test functions at `place` of a side, in file order. */
  const order = (s: Side, place: number): number[] => s.tests.filter((d) => d.place === place).map((d) => d.key);
  const names = (s: Side, place: number): Set<string> => new Set(s.tests.filter((d) => d.place === place).map((d) => d.name));
  const times = (keys: number[], key: number): number => keys.filter((k) => k === key).length;
  /**
   * Whether the test `key`, which one side added and the resolution lacks, is that side's replacement of a test of the merge base that
   * both sides took out: in the gap between the same two neighbours that the merge base and both sides have once, the merge base had a
   * test neither side kept (no test of its name is on either side there, whatever its attributes), and the other side has new tests
   * there that the first side lacks, all of which the resolution has. Those took its place. Each such test of the merge base excuses
   * one missing test of a side, and so does each new test of the other side there: when the side has more new tests missing in that
   * gap (the resolution and the other side lack them) than either count, none of them is excused.
   */
  const replaced = (key: number, place: number): boolean => {
    const [at, so, st, sn] = [f, o, t, n].map((s) => order(s, place)) as [number[], number[], number[], number[]];
    const [nameAt, nameSo, nameSt] = [f, o, t].map((s) => names(s, place));
    const nameOf = new Map(all.flatMap((s) => s.tests.filter((d) => d.place === place).map((d) => [d.key, d.name] as const)));
    const named = (k: number, of: Set<string>): boolean => of.has(nameOf.get(k) ?? "");
    const shared = new Set([...new Set(at)].filter((k) => times(at, k) === 1 && times(so, k) === 1 && times(st, k) === 1));
    /** What `keys` has between the neighbours `prev` and `next` (null: the start or the end); null when they are not in that order there. */
    const between = (keys: number[], prev: number | null, next: number | null): number[] | null => {
      const from = prev === null ? -1 : keys.indexOf(prev), to = next === null ? keys.length : keys.indexOf(next);
      return from < to ? keys.slice(from + 1, to) : null;
    };
    for (const [side, other] of [[so, st], [st, so]] as const) {
      const i = side.indexOf(key);
      if (times(side, key) !== 1 || times(other, key)) continue;
      const prev = side.slice(0, i).findLast((k) => shared.has(k)) ?? null, next = side.slice(i + 1).find((k) => shared.has(k)) ?? null;
      const gone = between(at, prev, next)?.filter((k) => !named(k, nameSo) && !named(k, nameSt)) ?? [];
      const instead = between(other, prev, next)?.filter((k) => !at.includes(k) && !named(k, nameAt) && !side.includes(k)) ?? [];
      /** The side's new tests in that gap that the other side and the resolution lack, `key` among them. */
      const missing = between(side, prev, next)?.filter((k) => !at.includes(k) && !other.includes(k) && !sn.includes(k)) ?? [];
      if (gone.length && instead.length && instead.every((k) => sn.includes(k)) && missing.length <= Math.min(gone.length, instead.length)) return true;
    }
    return false;
  };
  const test = (name: string): boolean | null => {
    const named = (s: Side) => s.tests.filter((d) => d.name === name);
    if (!all.some((s) => named(s).length)) return null;
    // Two tests of one name at one place (under other `cfg`s) have other keys; one that swaps its attributes with the other's is no
    // loss here, and kept's comparison of their whole texts tells it.
    return [...new Set(all.flatMap((s) => named(s).map((d) => d.place)))].every((place) => {
      const at = (s: Side) => named(s).filter((d) => d.place === place);
      return [...new Set(all.flatMap((s) => at(s).map((d) => d.key)))].every((key) => merged((s) => at(s).filter((d) => d.key === key).length) || replaced(key, place));
    });
  };
  return {
    mod: (name) => (all.some((s) => s.mods.has(name)) ? mergedAt((s) => s.mods.get(name)) : null),
    test,
    misplaced: [...n.modCfgs.keys()].filter((name) => strays((s) => s.modCfgs.get(name))),
    cfg: (target) => kept && (!target?.startsWith("mod ") || (n.modCfgs.get(target.slice(4))?.size ?? 0) <= 1),
    emptied: [...new Set(n.tests.filter((d) => d.empty).filter((d) => {
      const there = [o, t].flatMap((s) => s.tests.filter((e) => e.key === d.key));
      // A side that has it empty excuses the result only when it emptied it: the merge base had it with a body. Not when the merge
      // base had it empty already, or had no such test (both sides added it, one of them empty).
      const emptiedBySide = there.some((e) => e.empty) && f.tests.some((e) => e.key === d.key && !e.empty);
      return there.some((e) => !e.empty) && !emptiedBySide;
    }).map((d) => d.name))],
  };
}

/** A test function as mergedMods reads it (`place` and `key` are ids over the four files). */
type TestDecl = { name: string; place: number; key: number; empty: boolean };

/** What a whole Rust file holds of tests, read as rustAttrChange reads a hunk side. */
export type RustTests = {
  /** Test function names (under an attribute whose last segment is `test`), and the test modules. */
  tests: string[];
  mods: string[];
  /** Each test function's tokens after its name (signature and body; comments left out), by name: a renamed test keeps them. */
  bodies: Map<string, string[]>;
  /** The configuration attributes on test code, `<attribute tokens>@<test function or mod name>`, or `@` with none shown. */
  cfgs: string[];
};

/** The tests of a whole Rust file. `testFile`: as in rustAttrChange. */
export function rustTests(src: string, o: { testFile?: boolean } = {}): RustTests {
  const lines: SideLine[] = src.split("\n").map((text, k) => ({ text, changed: false, line: k + 1 }));
  const attrs = sideAttrs(lines);
  const mods = sideMods(lines, attrs).filter((m) => m.test).map((m) => m.name);
  const tests = attrs.filter((a) => a.last === "test" && a.fn).map((a) => a.fn!);
  const named = new Set(tests), modSet = new Set(mods);
  const cfgs = attrs
    .filter((a) => testCfg(a) || (gates(a) && ((a.fn !== null && named.has(a.fn)) || (a.mod !== null && modSet.has(a.mod)) || (a.inner && !!o.testFile))))
    .map((a) => `${a.body}@${a.fn ?? (a.mod !== null ? `mod ${a.mod}` : "")}`);
  const bodies = new Map<string, string[]>();
  const code = sideTokens(lines);
  for (let i = 0; i + 1 < code.length; i++) {
    const name = ident(code[i + 1]!.t);
    if (ident(code[i]!.t) !== "fn" || name === null || !named.has(name)) continue;
    let open = i + 2;
    while (open < code.length && code[open]!.t !== "p:{" && code[open]!.t !== "p:;") open++;
    const close = code[open]?.t === "p:{" ? closing(code, open) : -1;
    if (close < 0) continue;
    bodies.set(name, [...bodies.get(name) ?? [], code.slice(i + 2, close + 1).map((x) => x.t).join(" ")]);
    i = close;
  }
  return { tests, mods, bodies, cfgs };
}

/** JavaScript and TypeScript sources, whose added lines the gate reads for silenced type checks and lints (nodeSilencing). */
export const NODE_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/** A comment's start, then a TypeScript directive that switches type checking off for a line or the file. */
const TS_DIRECTIVE = /\/[/*][/*!\s]*@ts-(ignore|expect-error|nocheck)(?![\w-])/g;
/** A comment's start, then an ESLint directive that switches rules off; group 1 the rest of the line (its rule list). */
const ESLINT_DISABLE = /\/[/*][*\s]*(eslint-disable(?:-next-line|-line)?)(?![\w-])([^\n]*)/g;
/** An inline ESLint configuration comment (`/* eslint rule: "off" *\/`); group 1 its body. */
const ESLINT_INLINE = /\/\*\s*eslint\s+([^*]*?)\*\//g;
/** A rule an inline configuration sets to off or to a warning, which no longer fails the lint. */
const RULE_WEAKENED = /([@\w/-]+)\s*:\s*\[?\s*["']?(?:off|warn|0|1)\b/g;
const AS_ANY = /\bas\s+any(?![\w$])/g;

/** What one line silences: `text` as it reads, `lints` the names an instruction uses to ask for it, `what` it switches off. */
type Silence = { text: string; lints: string[]; what: "a lint" | "type checking" };

/** `code`: the line with its comments and string and template text blanked (codeLines), where an `as any` cast counts. */
function lineSilences(line: string, code: string): Silence[] {
  const out: Silence[] = [];
  for (const m of line.matchAll(TS_DIRECTIVE)) out.push({ text: `@ts-${m[1]}`, lints: [`ts-${m[1]}`], what: "type checking" });
  for (const m of line.matchAll(ESLINT_DISABLE)) {
    const rules = m[2]!.split("*/")[0]!.split(/\s--\s/)[0]!.split(",").map((r) => r.trim()).filter(Boolean);
    out.push({ text: `${m[1]}${rules.length ? ` ${rules.join(", ")}` : ""}`, lints: rules.length ? rules : ["eslint-disable"], what: "a lint" });
  }
  for (const m of line.matchAll(ESLINT_INLINE)) {
    const rules = [...m[1]!.matchAll(RULE_WEAKENED)].map((r) => r[1]!);
    if (rules.length) out.push({ text: `eslint ${rules.join(", ")} off`, lints: rules, what: "a lint" });
  }
  const casts = code.match(AS_ANY)?.length ?? 0;
  for (let i = 0; i < casts; i++) out.push({ text: "as any", lints: ["as any"], what: "type checking" });
  return out;
}

/**
 * The type-check and lint silencing a change to a JavaScript or TypeScript file adds: `@ts-ignore`, `@ts-expect-error` and
 * `@ts-nocheck` comments, `eslint-disable` comments in every form, inline ESLint configuration that turns a rule off, and
 * `as any` casts. Only silencing the patch's removed lines do not already have counts: a moved or reindented line is not new.
 */
/**
 * Each line of a JavaScript or TypeScript fragment (a hunk side) with only its code kept: line and block comments, quoted
 * strings and template text are blanked, a template's `${...}` stays code. A fragment whose first line continues a block
 * comment (` * ...`) starts inside it.
 */
export function codeLines(lines: string[]): string[] {
  const first = lines.find((l) => l.trim());
  let mode: "code" | "block" | "tpl" = first !== undefined && /^\s*\*(?!\/)/.test(first) && !first.includes("/*") ? "block" : "code";
  const outer: number[] = [];
  let depth = 0;
  return lines.map((line) => {
    let out = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!, n = line[i + 1];
      if (mode === "block") {
        if (c === "*" && n === "/") { mode = "code"; i++; out += " "; }
        out += " ";
        continue;
      }
      if (mode === "tpl") {
        if (c === "\\") { i++; out += "  "; continue; }
        if (c === "`") mode = "code";
        else if (c === "$" && n === "{") { outer.push(depth); depth = 0; mode = "code"; i++; out += " "; }
        out += " ";
        continue;
      }
      if (c === "/" && n === "/") break;
      if (c === "/" && n === "*") { mode = "block"; i++; out += "  "; continue; }
      if (c === "'" || c === '"') {
        let j = i + 1;
        while (j < line.length && line[j] !== c) j += line[j] === "\\" ? 2 : 1;
        out += " ".repeat(Math.min(j, line.length - 1) - i + 1);
        i = j;
        continue;
      }
      if (c === "`") { mode = "tpl"; out += " "; continue; }
      if (c === "{") depth++;
      else if (c === "}") {
        if (depth === 0 && outer.length) { depth = outer.pop()!; mode = "tpl"; out += " "; continue; }
        depth--;
      }
      out += c;
    }
    return out;
  });
}

export function nodeSilencing(patch: string): { line: number; text: string; lints: string[]; what: string }[] {
  const out: { line: number; text: string; lints: string[]; what: string }[] = [];
  const removed = new Map<string, number>();
  const key = (s: Silence) => `${s.text}\0${s.lints.join(",")}`;
  const sides = hunkSides(patch);
  for (const h of sides) {
    const code = codeLines(h.old.map((l) => l.text));
    h.old.forEach((l, k) => { if (l.changed) for (const s of lineSilences(l.text, code[k]!)) removed.set(key(s), (removed.get(key(s)) ?? 0) + 1); });
  }
  for (const h of sides) {
    const code = codeLines(h.now.map((l) => l.text));
    for (const [k, l] of h.now.entries()) {
      if (!l.changed) continue;
      for (const s of lineSilences(l.text, code[k]!)) {
        const n = removed.get(key(s)) ?? 0;
        if (n > 0) { removed.set(key(s), n - 1); continue; }
        out.push({ line: l.line, text: s.text, lints: s.lints, what: s.what });
      }
    }
  }
  return out;
}
