// The tests a car check runs: those of the test files a car changes. Pure: the caller reads the lines from the clone.
import { posix } from "node:path";
import { repoPath } from "../core/failure-locations.ts";

/** A line of a file at the car's tip. */
export type Line = { file: string; at: number; text: string };
export type Sources = {
  /** Of the changed Rust files: the lines with a test attribute or the start of an inline module. */
  marks: readonly Line[];
  /** Of all Rust files: `#[path]` attributes, each with the lines after it. */
  mounts: readonly Line[];
  /** Of every Cargo.toml: its tables, names and paths. */
  manifests: readonly Line[];
  /** The files that fit ROOTS. */
  roots: readonly string[];
};
/** `binary`: the package, or `package::name` for an integration test. `match`: where in the test's name each alternative begins. */
export type TestFile = { file: string; pkg: string; binary: string; match: string[] };
/** `left`: the changed test files that are not run, as there are too many. */
export type Selection = { files: TestFile[]; packages: string[]; targets: string[]; filters: string[]; left: number };

export const FILES_MAX = 200;
export const PACKAGES_MAX = 8;
/** Of all filters together; an argument of a build step holds 32,768 characters. */
const FILTER_CHARS = 24_000;
/** With more test binaries than this, all of the packages are built. */
const TARGETS_MAX = 8;

/** For `git grep -E`. */
export const GREP = {
  marks: "#\\[[A-Za-z0-9_:]*test(\\]|\\()|^(pub(\\([^)]*\\))? )?mod [A-Za-z0-9_]+ *\\{",
  mounts: "^#\\[path *= *\"",
  manifests: "^(\\[|(name|path) *=)",
};
/** Pathspecs of the files that Cargo takes for a library or a test binary by their place. */
export const ROOTS = [":(glob)**/src/lib.rs", ":(glob)**/tests/*.rs", ":(glob)**/tests/*/main.rs"];
const TEST = /^(\s*)(?!\s|\/\/).*#\[[A-Za-z0-9_:]*test(?:\]|\()/;
const INLINE = /^(?:pub(?:\([^)]*\))? )?mod (\w+) *\{/;

type Crate = { dir: string; name: string; roots: Set<string>; tests: Map<string, string>; lib: boolean };

function cratesOf({ manifests, roots }: Sources): Crate[] {
  const crates: Crate[] = [];
  for (const [file, lines] of Map.groupBy(manifests, (line) => line.file)) {
    const dir = file.slice(0, -"Cargo.toml".length);
    const crate: Crate = { dir, name: "", roots: new Set(["src/lib.rs", "src/main.rs"]), tests: new Map(), lib: roots.includes(`${dir}src/lib.rs`) };
    let table = "", name = "";
    for (const { text } of lines) {
      if (text.startsWith("[")) { [table, name] = [text.replace(/[\s[\]]|#.*/g, ""), ""]; crate.lib ||= table === "lib"; continue; }
      const [, key, value] = /^(name|path)\s*=\s*"([^"]+)"/.exec(text) ?? [];
      if (!key || !value) continue;
      if (key === "name") name = value;
      if (key === "name" && table === "package" && /^[A-Za-z0-9_-]+$/.test(value)) crate.name = value;
      if (key === "path" && (table === "lib" || table === "bin")) crate.roots.add(value);
      if (key === "path" && table === "test" && /^[A-Za-z0-9_-]+$/.test(name)) crate.tests.set(value, name);
    }
    if (crate.name) crates.push(crate);
  }
  return crates.sort((a, b) => b.dir.length - a.dir.length);
}

/** The files that a `#[path]` attribute puts at a module of another name than their own. */
function mountsOf(lines: readonly Line[]): Map<string, { parent: string; name: string }[]> {
  const mounts = new Map<string, { parent: string; name: string }[]>();
  let open: { file: string; at: number; path: string } | null = null;
  for (const { file, at, text } of lines) {
    const path = /^#\[path\s*=\s*"([^"]+)"\]/.exec(text)?.[1];
    if (path) open = { file, at, path };
    const name = /^(?:pub(?:\([^)]*\))? )?mod (\w+) *;/.exec(text)?.[1];
    if (!name || open?.file !== file || at - open.at > 3) continue;
    const target = posix.join(posix.dirname(file), open.path);
    mounts.set(target, [...(mounts.get(target) ?? []), { parent: file, name }]);
    open = null;
  }
  return mounts;
}

/** Selects the tests that the changed files hold: a filter that matches nothing does no harm, one that matches more costs time. */
export function testsOf(sources: Sources): Selection {
  const crates = cratesOf(sources), mounts = mountsOf(sources.mounts);
  const crateOf = (file: string) => crates.find((one) => file.startsWith(one.dir));

  /** Where the file's module is in its binary; none for one that no test binary holds. */
  function placesOf(file: string, depth = 0): { binary: string; modules: string[] }[] {
    const crate = crateOf(file);
    if (!crate || depth > 20) return [];
    const parents = mounts.get(file);
    if (parents) return parents.flatMap(({ parent, name }) => placesOf(parent, depth + 1).map(({ binary, modules }) => ({ binary, modules: [...modules, name] })));
    const path = file.slice(crate.dir.length), own = crate.tests.get(path);
    if (own) return [{ binary: `${crate.name}::${own}`, modules: [] }];
    if (crate.roots.has(path)) return [{ binary: crate.name, modules: [] }];
    const [top, ...rest] = path.replace(/\.rs$/, "").split("/");
    const at = rest.at(-1) === "mod" ? rest.slice(0, -1) : rest;
    if (top === "src") return [{ binary: crate.name, modules: at[0] === "bin" ? at.slice(2).filter((one, i) => i > 0 || one !== "main") : at }];
    if (top !== "tests" || !rest.length) return [];
    const [first, ...inner] = at as [string, ...string[]];
    const main = `tests/${first}${inner.length ? "/main" : ""}.rs`, name = crate.tests.get(main) ?? (sources.roots.includes(crate.dir + main) ? first : null);
    // Cargo refuses a whole run that names a test binary it does not have.
    return name === null ? [] : [{ binary: `${crate.name}::${name}`, modules: inner.length === 1 && inner[0] === "main" ? [] : inner }];
  }

  const found: TestFile[] = [];
  for (const [file, lines] of Map.groupBy(sources.marks, (line) => line.file)) {
    const inside = new Set<string>();
    let module: string | null = null;
    for (const { text } of lines) {
      const inline = INLINE.exec(text)?.[1];
      module = inline ?? module;
      const indent = TEST.exec(text)?.[1];
      if (indent !== undefined) inside.add(inline || indent ? (module === null ? "" : `${module}::`) : "[^:]+$");
    }
    const pkg = crateOf(file)?.name;
    if (!pkg || !inside.size || repoPath(file) === null) continue;
    for (const { binary, modules } of placesOf(file)) {
      const prefix = modules.map((one) => `${one}::`).join("");
      // An indented test under no module comes from a macro: anywhere in the file's module, but not in the whole crate.
      const match = [...inside].map((one) => prefix + one).filter(Boolean);
      if (/^[\w:-]+$/.test(binary) && modules.every((one) => /^\w+$/.test(one)) && match.length) found.push({ file, pkg, binary, match });
    }
  }

  const byPackage = [...Map.groupBy(found, (one) => one.pkg)].sort(([a, some], [b, more]) => more.length - some.length || (a < b ? -1 : 1));
  const files: TestFile[] = [];
  let chars = 0;
  for (const one of byPackage.slice(0, PACKAGES_MAX).flatMap(([, some]) => some)) {
    chars += one.match.join("|").length + 1;
    if (files.length >= FILES_MAX || chars > FILTER_CHARS) break;
    files.push(one);
  }
  const packages = [...new Set(files.map((one) => one.pkg))];
  const filters = packages.map((pkg) => [...Map.groupBy(files.filter((one) => one.pkg === pkg), (one) => one.binary)].map(([binary, some]) =>
    `(${binary === pkg ? `package(=${pkg}) & !kind(test)` : `binary_id(=${binary})`} & test(/^(?:${some.flatMap((one) => one.match).join("|")})/))`).join(" | "));
  const units = files.some((one) => one.binary === one.pkg), named = [...new Set(files.flatMap((one) => (one.binary === one.pkg ? [] : [one.binary.slice(one.pkg.length + 2)])))];
  const lib = crates.some((one) => one.lib && packages.includes(one.name));
  const targets = named.length > TARGETS_MAX ? ["--tests"] : [...(units ? [...(lib ? ["--lib"] : []), "--bins"] : []), ...named.map((name) => `--test=${name}`)];
  return { files, packages, targets, filters, left: new Set(found.map((one) => one.file)).size - new Set(files.map((one) => one.file)).size };
}
