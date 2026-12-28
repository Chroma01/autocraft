/**
 * The formatter step. /src is a writable overlay inside the step, so the formatted copy is made beside an untouched
 * copy and the unified diff of the two goes to /out. No artifact means nothing to format.
 */
/** Where the build image keeps its Rust toolchain. */
export const IMAGE_CARGO = "/usr/local/cargo";
export const IMAGE_RUSTUP = "/usr/local/rustup";
/** `edition_of`, for the files of the checkout in the folder `tree`. */
const editionIn = (tree: "a" | "b"): string[] => [
  `ed() { sed -n 's/^[[:space:]]*edition[[:space:]]*=[[:space:]]*"\\([0-9]*\\)".*/\\1/p' "$1" | head -n 1; }`,
  `edition_of() { d=$(dirname "${tree}/$1"); while :; do if [ -f "$d/Cargo.toml" ]; then e=$(ed "$d/Cargo.toml"); if [ -n "$e" ]; then echo "$e"; return; fi; if grep -q "^[[:space:]]*edition[.[:space:]]*\\(workspace\\|=[[:space:]]*{\\)" "$d/Cargo.toml"; then e=$(ed ${tree}/Cargo.toml); echo "\${e:-2015}"; return; fi; if grep -q "^[[:space:]]*\\[package\\]" "$d/Cargo.toml"; then echo 2015; return; fi; fi; [ "$d" = ${tree} ] && break; d=$(dirname "$d"); done; echo 2015; }`,
];
/** `env`, up to the arguments of the image's rustfmt or cargo-fmt. */
const imageTool = (name: "rustfmt" | "cargo-fmt") => `env -i PATH=${IMAGE_CARGO}/bin:/usr/bin:/bin HOME=/tmp RUSTUP_HOME=${IMAGE_RUSTUP} CARGO_HOME=${IMAGE_CARGO} ${IMAGE_CARGO}/bin/${name}`;
const RUSTFMT = imageTool("rustfmt");
/** Half of what the step of FORMAT_EACH_SCRIPT has (src/train/car-check.ts): a step that reaches its limit fails its task. */
const CARGO_FMT_SEC = 300;
/** How many files that step formats at a time. */
const FORMAT_JOBS = 8;
export const FORMAT_SCRIPT = [
  // `set -f`: the file list is never glob-expanded.
  "set -e", "set -f", "mkdir -p /tmp/w", "cp -a /src /tmp/w/a", "cp -a /src /tmp/w/b", "cd /tmp/w",
  // The PR controls `.cargo/config.toml` (aliases) and `rust-toolchain.toml`: the image's rustfmt runs on the named files
  // directly, by absolute path, from outside the checkout, under an empty environment with the toolchain paths fixed.
  // rustfmt run on a file parses and formats it as its crate's edition, like `cargo fmt`: the nearest Cargo.toml's
  // `edition`, the workspace's for `edition.workspace = true`, 2015 (Cargo's default) when none is set.
  'files="$*"',
  ...editionIn("b"),
  // A named path that is a symlink or resolves outside the checkout is refused, so rustfmt never writes through a link.
  // A file rustfmt cannot parse is listed in fmt-err.txt (an `@@ path` line, then rustfmt's output) and the run goes on.
  ": > /tmp/w/fmt-err.txt",
  `for f in $files; do r=$(realpath -- "b/$f" 2>/dev/null || true); case "$r" in /tmp/w/b/*) ;; *) printf '%s\\n' "@@ $f" "refused: the path is a symlink or leaves the checkout" >> /tmp/w/fmt-err.txt; continue;; esac; if ! o=$(${RUSTFMT} --edition "$(edition_of "$f")" "b/$f" 2>&1); then printf '%s\\n' "@@ $f" "$o" >> /tmp/w/fmt-err.txt; fi; done`,
  "if [ -s /tmp/w/fmt-err.txt ]; then cp /tmp/w/fmt-err.txt /out/fmt-err.txt; fi",
  ": > /tmp/w/format.txt",
  'for f in $files; do if ! cmp -s "a/$f" "b/$f"; then echo "diff -uN a/$f b/$f" >> /tmp/w/format.txt; diff -uN "a/$f" "b/$f" >> /tmp/w/format.txt || true; fi; done',
  "if [ -s /tmp/w/format.txt ]; then cp /tmp/w/format.txt /out/format.txt; fi",
].join("; ");
/**
 * The same for a check that blames whoever changed a file. A rustfmt that is given a file goes on to the modules it declares, with that
 * file's edition, and rewrites them. So each file goes through its standard input, where it follows none, and only that file is written.
 * There rustfmt does not see how a crate reaches the file: under `#[rustfmt::skip]`, by a `#[path]` in a crate of another edition, or not at
 * all. So the image's `cargo fmt --all -- --check` runs as well, and a file is in the difference only when both call it unformatted, and
 * formatted only when neither does. The formatted files go to /out too, a line each: that a file is not in the difference proves nothing,
 * since the two may disagree and an artifact that is too large is dropped.
 */
export const FORMAT_EACH_SCRIPT = [
  "set -e", "set -f", "mkdir -p /tmp/w/b", "ln -s /src /tmp/w/a", "cd /tmp/w", 'files="$*"', ...editionIn("a"),
  // rustfmt looks for its settings beside a file that it is given, and does not know where its standard input comes from.
  'config_of() { d=$(dirname "a/$1"); while :; do for c in .rustfmt.toml rustfmt.toml; do if [ -f "$d/$c" ]; then echo "$d/$c"; return; fi; done; [ "$d" = a ] && return; d=$(dirname "$d"); done; }',
  `skip() { printf '%s\\n' "@@ $f" "$1" >> fmt-err.$k; }`, "root=$(realpath /src)",
  // From here, outside the checkout, Cargo reads no settings or toolchain of a pull request. It names a file by the way that led to it.
  `said=0; timeout -k 10 ${CARGO_FMT_SEC} ${imageTool("cargo-fmt")} --all --manifest-path "$root/Cargo.toml" -- --check -l > named.txt 2> /dev/null || said=$?`,
  "xargs -r -d '\\n' realpath -- < named.txt > unformatted.txt 2> /dev/null || true",
  // It ends with 1 for a file that is not formatted, and also when it could not read the workspace.
  'answered=; if [ "$said" = 0 ] || { [ "$said" = 1 ] && [ -s unformatted.txt ]; }; then answered=1; fi',
  // Each of the jobs takes every so many-th file, and writes files of its own.
  [
    "judge() { i=0; for f in $files; do",
    `i=$((i + 1)); [ $((i % ${FORMAT_JOBS})) = "$k" ] || continue;`,
    'if [ "$(realpath -- "a/$f" 2>/dev/null)" != "$root/$f" ] || [ ! -f "a/$f" ]; then skip "refused: the path is a symlink or no file"; continue; fi;',
    // These name files, which the standard input has none of.
    `c=$(config_of "$f"); if [ -n "$c" ] && grep -Eq '^[[:space:]]*(ignore|format_generated_files)' "$c"; then skip "not checked: $c leaves files out"; continue; fi;`,
    'mkdir -p "b/$(dirname "$f")";',
    `if ! ${RUSTFMT} --edition "$(edition_of "$f")" \${c:+--config-path "$c"} < "a/$f" > "b/$f" 2> said.$k; then skip "$(cat said.$k)"; continue; fi;`,
    'if [ -z "$answered" ]; then skip "cargo fmt gave no answer"; continue; fi;',
    'clean=; if cmp -s "a/$f" "b/$f"; then clean=1; fi; named=; if grep -Fxq -- "$root/$f" unformatted.txt; then named=1; fi;',
    'if [ "$clean" != "$named" ]; then',
    `if [ -n "$clean" ]; then printf '%s\\n' "$f" >> formatted.$k; else echo "diff -uN a/$f b/$f" >> format.$k; diff -uN "a/$f" "b/$f" >> format.$k || true; fi;`,
    'else skip "rustfmt and cargo fmt do not agree"; fi;',
    "done; }",
  ].join(" "),
  `jobs=; k=0; while [ $k -lt ${FORMAT_JOBS} ]; do (judge) & jobs="$jobs $!"; k=$((k + 1)); done; for job in $jobs; do wait $job; done`,
  "set +f", "for one in fmt-err format formatted; do cat $one.[0-9]* > $one.txt 2> /dev/null || true; if [ -s $one.txt ]; then cp $one.txt /out/$one.txt; fi; done",
].join("; ");
/**
 * The files of the checkout that the image's `cargo fmt` would change, a line each, in UNFORMATTED_ARTIFACT; none when it could not
 * read the workspace. Run from outside the checkout, whose Cargo settings and toolchain it does not read.
 */
export const UNFORMATTED_SCRIPT = [
  "set -e", "mkdir -p /tmp/w", "cd /tmp/w", "root=$(realpath /src)",
  `timeout -k 10 ${CARGO_FMT_SEC} ${imageTool("cargo-fmt")} --all --manifest-path "$root/Cargo.toml" -- --check -l > named.txt 2> /dev/null || true`,
  `xargs -r -d '\\n' realpath --relative-to="$root" -- < named.txt 2> /dev/null | sort -u > unformatted.txt || true`,
  "if [ -s unformatted.txt ]; then cp unformatted.txt /out/unformatted.txt; fi",
].join("; ");
export const UNFORMATTED_ARTIFACT = "unformatted.txt";
export const FORMAT_ARTIFACT = "format.txt";
/** Of FORMAT_EACH_SCRIPT: the files that the formatter leaves as they are. */
export const FORMATTED_ARTIFACT = "formatted.txt";

/** The formatter's `diff -ruN a b` output as a git-format diff, which validatePatch and `git apply` read. */
export function gitFormatDiff(text: string): string {
  return text.split("\n").map((l) => {
    const m = /^diff .* a\/(\S+) b\/(\S+)$/.exec(l);
    if (m) return `diff --git a/${m[1]} b/${m[2]}`;
    return l.startsWith("--- ") || l.startsWith("+++ ") ? l.replace(/\t.*$/, "") : l;
  }).join("\n");
}
