// The tests a car check runs: those of the test files a car changes. Pure: the caller reads the lines from the clone.
import { posix } from "node:path";
import { repoPath } from "../core/failure-locations.ts";
import { parseToml, type TomlTable } from "../core/toml.ts";

/** A line of a file at the car's tip. */
export type Line = { file: string; at: number; text: string };
export type Sources = {
  /** Of the changed Rust files: the lines with a test attribute or the start of an inline module. */
  marks: readonly Line[];
  /** Of all Rust files: `#[path]` attributes, each with the lines after it. */
  mounts: readonly Line[];
  /** Every line of every Cargo.toml. */
  manifests: readonly Line[];
  /** The files that fit ROOTS. */
  roots: readonly string[];
};
/**
 * `binary`: the package, or `package::name` for an integration test. `match`: where in the test's name each alternative begins. `sure`: a
 * test of such a name can be in no other file.
 */
export type TestFile = { file: string; pkg: string; binary: string; match: string[]; sure: boolean };
/** One test, by its path in the code of a binary. */
export type TestName = { pkg: string; binary: string; name: string };
/** The arguments of a run: `targets` are Cargo's, `filters` nextest's. */
export type TestRun = { targets: string[]; filters: string[] };
/** `left`: the changed test files that are not run, as there are too many. `outside`: those that Cargo's workspace does not run. */
export type Selection = TestRun & { files: TestFile[]; left: number; outside: string[] };

export const FILES_MAX = 200;
export const PACKAGES_MAX = 8;
/** Of all filters together; an argument of a build step holds 32,768 characters. */
const FILTER_CHARS = 24_000;
/** With more names of test binaries than this, all are built. */
const TARGETS_MAX = 8;

/** For `git grep -E`. */
export const GREP = {
  marks: "#\\[[A-Za-z0-9_:]*test(\\]|\\()|^(pub(\\([^)]*\\))? )?mod [A-Za-z0-9_]+ *\\{",
  mounts: "^#\\[path *= *\"",
  manifests: "^",
};
/** Pathspecs of the files that Cargo takes for a library or a test binary by their place. */
export const ROOTS = [":(glob)**/src/lib.rs", ":(glob)**/tests/*.rs", ":(glob)**/tests/*/main.rs"];
const TEST = /^(\s*)(?!\s|\/\/).*#\[[A-Za-z0-9_:]*test(?:\]|\()/;
const INLINE = /^(?:pub(?:\([^)]*\))? )?mod (\w+) *\{/;

type Named = { name: string; path: string | null; optional: boolean };
/** `roots`: the crate roots of its library and programs. `member`: Cargo knows it as a package of the repository's workspace. */
type Crate = { dir: string; name: string; member: boolean; lib: boolean; roots: Map<string, "lib" | "bin">; tests: Named[]; autotests: boolean };
/** `sure`: the crate has no other place of the same name, as a library and a program may both have. */
type Place = { binary: string; modules: string[]; sure: boolean };

/** Steps through the files that mount each other, for one file: a hostile tree has loops and fans, and ordinary code needs a few. */
const VISITS_MAX = 50;
const PLACES_MAX = 8;
const MANIFEST_CHARS = 500_000;
/** Attributes and declarations are short. */
const LINE_CHARS = 500;

const tableOf = (value: unknown): TomlTable => (value && typeof value === "object" && !Array.isArray(value) ? value as TomlTable : {});
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const nameOf = (value: unknown): string => (typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value) ? value : "");

function manifestOf(text: string | undefined): TomlTable {
  if (text === undefined || text.length > MANIFEST_CHARS) return {};
  try {
    const read = parseToml(text);
    return read.ok ? read.data : {};
  } catch {
    // Tables nested without end.
    return {};
  }
}

/** Whether a folder fits an entry of `members`. A sign that is not read here fits nothing, so its crates are left out. */
function fits(entry: unknown, dir: string): boolean {
  if (typeof entry !== "string") return false;
  const want = posix.normalize(entry).replace(/\/$/, "").split("/"), have = dir.split("/");
  return want.length === have.length && want.every((one, i) => {
    const [head = "", tail, more] = one.split("*"), own = have[i]!;
    return tail === undefined ? one === own : more === undefined && own.length >= head.length + tail.length && own.startsWith(head) && own.endsWith(tail);
  });
}

/** The files that a `#[path]` attribute puts at a module of another name than their own. */
function mountsOf(lines: readonly Line[]): Map<string, { parent: string; name: string }[]> {
  const mounts = new Map<string, { parent: string; name: string }[]>();
  let open: { file: string; at: number; path: string } | null = null;
  for (const { file, at, text: whole } of lines) {
    const text = whole.slice(0, LINE_CHARS), path = /^#\[path\s*=\s*"([^"]+)"\]/.exec(text)?.[1];
    if (path) open = { file, at, path };
    const name = /^(?:pub(?:\([^)]*\))? )?mod (\w+) *;/.exec(text)?.[1];
    if (!name || open?.file !== file || at - open.at > 3) continue;
    const target = posix.join(posix.dirname(file), open.path), own = mounts.get(target) ?? mounts.set(target, []).get(target)!;
    if (own.length < PLACES_MAX) own.push({ parent: file, name });
    open = null;
  }
  return mounts;
}

/**
 * `crateWith`: the package of the workspace, if it has this test binary. `isGated`: a package of the workspace has an integration test of
 * this name that needs features, and Cargo refuses to be asked for the name.
 */
export type Tree = { crateOf(file: string): Crate | null; placesOf(file: string): Place[]; crateWith(pkg: string, binary: string): Crate | null; isGated(name: string): boolean };

/** Where files are in the crates of the repository's workspace. */
export function treeOf(sources: Pick<Sources, "manifests" | "mounts" | "roots">): Tree {
  const mounts = mountsOf(sources.mounts), roots = new Set(sources.roots), crates = new Map<string, Crate | null>();
  const texts = new Map([...Map.groupBy(sources.manifests, (line) => line.file)].map(([file, lines]) => [file, lines.map((line) => line.text).join("\n")]));
  const { members, exclude } = tableOf(manifestOf(texts.get("Cargo.toml"))["workspace"]);

  function read(dir: string): Crate | null {
    const data = manifestOf(texts.get(`${dir}Cargo.toml`)), pack = tableOf(data["package"]), lib = tableOf(data["lib"]), name = nameOf(pack["name"]), folder = dir.slice(0, -1);
    if (!name) return null;
    const out = listOf(exclude).some((one) => typeof one === "string" && `${folder}/`.startsWith(`${posix.normalize(one).replace(/\/$/, "")}/`));
    const named = (key: string) => listOf(data[key]).map(tableOf).map((one): Named => ({ name: nameOf(one["name"]), path: typeof one["path"] === "string" ? posix.normalize(one["path"]) : null, optional: one["required-features"] !== undefined }));
    return {
      dir, name, member: !dir || (data["workspace"] === undefined && !out && listOf(members).some((one) => fits(one, folder))),
      lib: data["lib"] !== undefined || roots.has(`${dir}src/lib.rs`), tests: named("test"), autotests: pack["autotests"] !== false,
      roots: new Map<string, "lib" | "bin">([["src/main.rs", "bin"], ...named("bin").flatMap(({ path }) => (path ? [[path, "bin"] as const] : [])), [typeof lib["path"] === "string" ? posix.normalize(lib["path"]) : "src/lib.rs", "lib"]]),
    };
  }
  function crateOf(file: string): Crate | null {
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
      const at = dir === "." ? "" : `${dir}/`;
      if (texts.has(`${at}Cargo.toml`)) return crates.get(at) ?? crates.set(at, read(at)).get(at)!;
      if (!at || dir === "/") return null;
    }
  }

  /** The test binary with this root, if Cargo builds it without being given features: a run that names another one is refused whole. */
  function testOf(crate: Crate, main: string): string | null {
    const own = crate.tests.find(({ name, path }) => name && (path ? path === main : main === `tests/${name}.rs` || main === `tests/${name}/main.rs`));
    if (own) return own.optional ? null : `${crate.name}::${own.name}`;
    return crate.autotests && roots.has(crate.dir + main) && /^tests\/[^/]+(?:\/main)?\.rs$/.test(main) ? `${crate.name}::${main.split("/")[1]!.replace(/\.rs$/, "")}` : null;
  }

  const packages = () => [...texts.keys()].flatMap((file) => crateOf(file) ?? []).filter((one) => one.member);
  const isGated = (name: string) => packages().some((crate) => crate.tests.some((one) => one.name === name && one.optional));
  function crateWith(pkg: string, binary: string): Crate | null {
    const crate = packages().find((one) => one.name === pkg);
    if (!crate || binary === pkg) return crate ?? null;
    const name = binary.slice(pkg.length + 2), path = crate.tests.find((one) => one.name === name)?.path;
    return [...(path ? [path] : []), `tests/${name}.rs`, `tests/${name}/main.rs`].some((main) => testOf(crate, main) === binary) ? crate : null;
  }

  function placesOf(file: string, budget = { visits: VISITS_MAX }): Place[] {
    if (budget.visits-- <= 0) return [];
    const crate = crateOf(file);
    if (!crate?.member) return [];
    const mounted = (mounts.get(file) ?? []).flatMap(({ parent, name }) => placesOf(parent, budget).map((place) => ({ ...place, modules: [...place.modules, name] })));
    // One that only a build script or an example mounts is a module by its own name as well.
    if (mounted.length) return mounted.slice(0, PLACES_MAX);
    const path = file.slice(crate.dir.length), root = crate.roots.get(path), test = testOf(crate, path);
    if (test) return [{ binary: test, modules: [], sure: true }];
    if (root) return [{ binary: crate.name, modules: [], sure: root === "lib" }];
    const [top, ...rest] = path.replace(/\.rs$/, "").split("/");
    const at = rest.at(-1) === "mod" ? rest.slice(0, -1) : rest;
    if (top === "src" && at[0] === "bin") return [{ binary: crate.name, modules: at.slice(2).filter((one, i) => i > 0 || one !== "main"), sure: false }];
    if (top === "src") return [{ binary: crate.name, modules: at, sure: true }];
    const binary = top === "tests" && at.length > 1 ? testOf(crate, `tests/${at[0]}/main.rs`) : null;
    return binary ? [{ binary, modules: at.slice(1), sure: true }] : [];
  }
  return { crateOf, placesOf: (file) => placesOf(file), crateWith, isGated };
}

/**
 * The run of tests by the start of their names. It builds the whole workspace, as the warm build does: Cargo takes the features of a
 * dependency from the packages it is asked for, so with fewer of them it compiles dependencies again. `lib`: whether one of the packages
 * has a library, or Cargo refuses to be asked for it.
 */
function runOf(files: readonly Pick<TestFile, "pkg" | "binary" | "match">[], lib: boolean, tree: Tree): TestRun {
  const packages = [...new Set(files.map((one) => one.pkg))];
  const filters = packages.map((pkg) => [...Map.groupBy(files.filter((one) => one.pkg === pkg), (one) => one.binary)].map(([binary, some]) =>
    `(${binary === pkg ? `package(=${pkg}) & !kind(test)` : `binary_id(=${binary})`} & test(/^(?:${some.flatMap((one) => one.match).join("|")})/))`).join(" | "));
  const units = files.some((one) => one.binary === one.pkg), named = [...new Set(files.flatMap((one) => (one.binary === one.pkg ? [] : [one.binary.slice(one.pkg.length + 2)])))];
  const targets = named.length > TARGETS_MAX || named.some(tree.isGated) ? ["--tests"] : [...(units ? [...(lib ? ["--lib"] : []), "--bins"] : []), ...named.map((name) => `--test=${name}`)];
  return { targets: ["--workspace", ...targets], filters };
}

/** The run of single tests. The tree must have their binaries: Cargo refuses a run that names one it does not know. */
export const runOfTests = (tests: readonly TestName[], tree: Tree): TestRun =>
  runOf(tests.map(({ pkg, binary, name }) => ({ pkg, binary, match: [`${name}$`] })), tests.some(({ pkg, binary }) => tree.crateWith(pkg, binary)?.lib), tree);

/** Selects the tests that the changed files hold: a filter that matches nothing does no harm, one that matches more costs time. */
export function testsOf(marks: Sources["marks"], tree: Tree): Selection {
  const found: TestFile[] = [], outside: string[] = [];
  for (const [file, lines] of Map.groupBy(marks, (line) => line.file)) {
    const inside = new Set<string>();
    let module: string | null = null;
    for (const { text: whole } of lines) {
      const text = whole.slice(0, LINE_CHARS), inline = INLINE.exec(text)?.[1];
      module = inline ?? module;
      const indent = TEST.exec(text)?.[1];
      if (indent !== undefined) inside.add(inline || indent ? (module === null ? "" : `${module}::`) : "[^:]+$");
    }
    if (!inside.size || repoPath(file) === null) continue;
    const pkg = tree.crateOf(file)?.name, places = tree.placesOf(file);
    if (!pkg || !places.length) { outside.push(file); continue; }
    for (const { binary, modules, sure } of places) {
      const prefix = modules.map((one) => `${one}::`).join("");
      // An indented test under no module comes from a macro: anywhere in the file's module, but not in the whole crate.
      const match = [...inside].map((one) => prefix + one).filter(Boolean);
      // A library and a program both have a root, and the filter takes the tests of both.
      if (modules.every((one) => /^\w+$/.test(one)) && match.length) found.push({ file, pkg, binary, match, sure: sure && !inside.has("") && (binary !== pkg || modules.length > 0) });
    }
  }

  const byPackage = [...Map.groupBy(found, (one) => one.pkg)].sort(([a, some], [b, more]) => more.length - some.length || (a < b ? -1 : 1));
  const files: TestFile[] = [];
  let chars = 0;
  for (const one of byPackage.slice(0, PACKAGES_MAX).flatMap(([, some]) => some)) {
    const own = one.match.join("|").length + 1;
    if (files.length >= FILES_MAX) break;
    if (chars + own > FILTER_CHARS) continue;
    chars += own;
    files.push(one);
  }
  return { files, ...runOf(files, files.some((one) => tree.crateOf(one.file)?.lib === true), tree), left: new Set(found.map((one) => one.file)).size - new Set(files.map((one) => one.file)).size, outside };
}
