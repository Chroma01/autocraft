// What keeps a PR off the merge rule by its diff: README or brand files, third-party links in docs.
import { test } from "node:test";
import assert from "node:assert/strict";
import "./scratch.ts";
import { diffSize } from "../src/core/diff-size.ts";
import { sensitiveReasons } from "../src/core/sensitive.ts";
import { sensitiveReader } from "../src/core/sensitive-read.ts";
import { loadOwners } from "../src/owners.ts";

const diff = (path: string, ...added: string[]) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,${added.length} @@\n${added.map((l) => `+${l}`).join("\n")}\n`;

test("sensitive content", () => {
  assert.deepEqual(sensitiveReasons(diff("docs/Readme.md", "text"), "home-org"), ["changes the README"]);
  assert.deepEqual(sensitiveReasons(diff("docs/brand/mark.svg", "<svg/>"), "home-org"), ["changes brand files"]);
  assert.deepEqual(sensitiveReasons(diff("docs/guide.md", "![badge](https://img.shields.io/x.svg)"), "home-org"), ["adds a third-party image or link"]);
  assert.deepEqual(sensitiveReasons(diff("docs/guide.md", "see https://github.com/home-org/app and https://home-org.github.io/x"), "home-org"), []);
  for (const l of ["see //evil.example/x", "see www.evil.example", "see &#x68;ttps&colon;&sol;&sol;evil.example", "see https:\\\\evil.example", "see https://github.com/other/repo"]) {
    assert.deepEqual(sensitiveReasons(diff("docs/guide.md", l), "home-org"), ["adds a third-party image or link"], l);
  }
  // Code, even with a URL in it, and removed lines do not count.
  assert.deepEqual(sensitiveReasons(diff("src/a.ts", "fetch('https://example.com')"), "home-org"), []);
  assert.deepEqual(sensitiveReasons("diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n@@ -1 +0,0 @@\n-https://example.com\n", "home-org"), []);
});

test("a diff GitHub does not serve is checked from git, and a diff neither gives is a read failure that names why", async () => {
  loadOwners(() => ({ rows: [{ name: "demo", owner: "acme" }], home: "acme" }));
  const at = { head: "a".repeat(40), base: "b".repeat(40) };
  const unserved = async () => ({ ok: false as const, tooLarge: true, error: "HTTP 406", at });
  const fromGit = sensitiveReader({ diff: unserved, git: async () => ({ ok: true, text: diff("docs/Readme.md", "text"), mergeBase: at.base }) });
  assert.deepEqual(await fromGit("demo", 1, at.head, "main"), { reasons: ["changes the README"], mergeBase: at.base });
  const neither = sensitiveReader({ diff: unserved, git: async () => ({ ok: false, tooLarge: false, error: "commit gone" }) });
  const failed = await neither("demo", 2, at.head, "main");
  assert.ok("diffError" in failed && failed.diffError.includes("commit gone"));
  // GitHub that does not give the pull request at the head says nothing about its diff.
  for (const r of [{ error: "the pull request: HTTP 502" }, { error: "head moved to ccccccc since aaaaaaa", moved: "c".repeat(40) }]) {
    const down = sensitiveReader({ diff: async () => ({ ok: false, tooLarge: false, ...r }), git: async () => { throw new Error("git is not asked"); } });
    assert.deepEqual(await down("demo", 3, at.head, "main"), { error: r.error });
  }
});

test("an oversize change and a whole-file line-ending rewrite are off the merge rule; whitespace does not count as size", () => {
  const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i));
  const big = diff("src/lib.rs", ...lines(450, (i) => `let a${i} = ${i};`));
  assert.ok(sensitiveReasons(big, "home-org").some((r) => r.includes("over the automatic rule's cap")), "450 new lines are over the cap");
  const old = lines(4000, (i) => `    let a${i} = ${i};`);
  const crlf = `diff --git a/src/big.rs b/src/big.rs\n--- a/src/big.rs\n+++ b/src/big.rs\n@@ -1,4000 +1,4000 @@\n${old.map((l) => `-${l}`).join("\n")}\n${old.map((l) => `+${l}\r`).join("\n")}\n`;
  const reasons = sensitiveReasons(crlf, "home-org");
  assert.ok(reasons.some((r) => r.includes("rewrites the line endings or formatting") && r.includes("src/big.rs")), "a CRLF conversion is churn");
  assert.ok(!reasons.some((r) => r.includes("cap")), "a line-ending change is no size");
  assert.deepEqual(sensitiveReasons(diff("src/lib.rs", ...lines(40, (i) => `x${i}();`)), "home-org"), [], "a small fix passes");
});

test("a size above M, read from the diff, is off the merge rule, though under the cap on changed lines", () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `let a${i} = ${i};`);
  const sizeOf = (n: number) => sensitiveReasons(diff("src/lib.rs", ...lines(n)), "home-org").filter((r) => r.includes("size above"));
  assert.deepEqual(sizeOf(300), [], "300 lines is M");
  assert.equal(sizeOf(301).length, 1, "301 lines is L");
  // Removed lines and a lockfile's lines count, as GitHub counts additions and deletions.
  const mixed = `${diff("src/a.rs", ...lines(200))}${diff("Cargo.lock", ...lines(101))}`;
  assert.equal(sensitiveReasons(mixed, "home-org").filter((r) => r.includes("size above")).length, 1);
});

test("a line moved across unchanged context counts as a removal and an addition", () => {
  const header = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n";
  const count = (body: string, n = 2) => diffSize(header + `@@ -1,${n} +1,${n} @@\n` + body).lines;
  assert.equal(count("-start();\n finish();\n+start();\n"), 2);
  assert.equal(count("-start();\n-finish();\n+  finish();\n+  start();\n"), 2);
  assert.equal(count("-start();\n+  start();\n finish();\n"), 0);
  assert.equal(count("-start();\n \n+start();\n"), 0);

  // Git can align the unindented copy as context even though only indentation changed.
  assert.equal(count("-  start();\n start();\n+  start();\n"), 0);
  assert.equal(count("-  start();\n start();\n-finish();\n+  start();\n+return;\n", 3), 2);
});

test("repeated reindentation between two edits is churn even in a large hunk", () => {
  const header = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n";
  const old = "-before();\n" + "-run();\n".repeat(8000) + "-quit();\n";
  const next = "+after();\n" + "+  run();\n".repeat(8000) + "+exit();\n";
  assert.deepEqual(diffSize(header + "@@ -1,8002 +1,8002 @@\n" + old + next), { lines: 4, churn: ["src/lib.rs"] });
});

test("the merge cap ignores whitespace before counting moved blocks", () => {
  const header = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n";
  const moved = (n: number) => {
    const groups = Array.from({ length: n }, (_, i) => {
      const calls = i < 25 ? [`first${i}();`, `second${i}();`] : [`call${i}();`];
      return [...calls.map((s) => "-" + s), ` anchor${i}();`, ...calls.map((s) => "+  " + s)].join("\n");
    });
    const length = n * 2 + 25;
    return header + `@@ -1,${length} +1,${length} @@\n` + groups.join("\n") + "\n";
  };
  // Ignoring indentation, the single anchor moves in each group, even beside two calls.
  assert.equal(diffSize(moved(200)).lines, 400);
  assert.equal(diffSize(moved(201)).lines, 402);
  // (Its 450 raw added and removed lines are a size above M, which the cap does not count.)
  assert.deepEqual(sensitiveReasons(moved(200), "home-org"), ["changes 450 lines, a size above the automatic rule's S and M"]);
  assert.ok(sensitiveReasons(moved(201), "home-org").some((r) => r.includes("changes 402 lines")));
  const large = moved(500);
  assert.ok(sensitiveReasons(large, "home-org").some((r) => r.includes("changes at least") && r.includes("over the automatic rule's cap")));
  const formatted = "@@ -2000,2000 +2000,2000 @@\n" + "-run();\n".repeat(2000) + "+  run();\n".repeat(2000);
  assert.deepEqual(diffSize(large + formatted).churn, ["src/lib.rs"]);
});
