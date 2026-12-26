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
/** `env`, up to the arguments of the image's rustfmt. */
const RUSTFMT = `env -i PATH=${IMAGE_CARGO}/bin:/usr/bin:/bin HOME=/tmp RUSTUP_HOME=${IMAGE_RUSTUP} CARGO_HOME=${IMAGE_CARGO} ${IMAGE_CARGO}/bin/rustfmt`;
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
 * The files that are formatted go to /out as well, a line each: that a file is not in the difference proves nothing, since an artifact that
 * is too large is dropped.
 */
export const FORMAT_EACH_SCRIPT = [
  "set -e", "set -f", "mkdir -p /tmp/w/b", "ln -s /src /tmp/w/a", "cd /tmp/w", 'files="$*"', ...editionIn("a"),
  // rustfmt looks for its settings beside a file that it is given, and does not know where its standard input comes from.
  'config_of() { d=$(dirname "a/$1"); while :; do for c in .rustfmt.toml rustfmt.toml; do if [ -f "$d/$c" ]; then echo "$d/$c"; return; fi; done; [ "$d" = a ] && return; d=$(dirname "$d"); done; }',
  `skip() { printf '%s\\n' "@@ $f" "$1" >> fmt-err.txt; }`, ": > fmt-err.txt", ": > format.txt", ": > formatted.txt", "root=$(realpath /src)",
  [
    "for f in $files; do",
    'if [ "$(realpath -- "a/$f" 2>/dev/null)" != "$root/$f" ] || [ ! -f "a/$f" ]; then skip "refused: the path is a symlink or no file"; continue; fi;',
    // These name files, which the standard input has none of.
    `c=$(config_of "$f"); if [ -n "$c" ] && grep -Eq '^[[:space:]]*(ignore|format_generated_files)' "$c"; then skip "not checked: $c leaves files out"; continue; fi;`,
    'mkdir -p "b/$(dirname "$f")";',
    `if ! ${RUSTFMT} --edition "$(edition_of "$f")" \${c:+--config-path "$c"} < "a/$f" > "b/$f" 2> said.txt; then skip "$(cat said.txt)"; continue; fi;`,
    `if cmp -s "a/$f" "b/$f"; then printf '%s\\n' "$f" >> formatted.txt; else echo "diff -uN a/$f b/$f" >> format.txt; diff -uN "a/$f" "b/$f" >> format.txt || true; fi;`,
    "done",
  ].join(" "),
  "for one in fmt-err.txt format.txt formatted.txt; do if [ -s $one ]; then cp $one /out/$one; fi; done",
].join("; ");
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
