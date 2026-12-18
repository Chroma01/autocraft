// The review as posted on GitHub: the model's paragraphs and lists survive cleaning, and on a pull request the findings its diff
// holds become inline comments while the rest stay in the body. A repo's review format changes only what it names.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionInput, SessionReport, Task } from "../src/task/contract.ts";
import { reviewKind, reviewOnPr } from "../src/task/kinds/review.ts";
import { DEFAULT_REVIEW_FORMAT } from "../src/prompts/review-settings.ts";
import { loadOwners } from "../src/owners.ts";

const HEAD = "c".repeat(40);
const task: Task = {
  id: 1, item: { repo: "app", number: 7 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: 3, createdAt: "2026-12-18T10:00:00.000Z", endedAt: null,
};
const diff = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1,2 +1,3 @@\n fn a() {}\n+fn b() { a() }\n fn c() {}\n";
const input = { task, item: { title: "Add b", body: "", comments: [] }, diff, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null } as SessionInput;

test("a posted review keeps the model's paragraphs and lists, strips mentions and outside links, and puts findings the diff holds inline", () => {
  loadOwners(() => ({ rows: [{ name: "app", owner: "acme" }], home: "acme" }));
  const report = {
    outcome: "replied",
    summary: "Adds b, which calls a.\n\nThanks @someone, see https://evil.example/x and [ours](https://github.com/acme/app/pull/1).",
    checked: "- the callers of a\n- the empty input",
    findings: [
      { title: "b drops the result of a", detail: "When a fails, b goes on.\n\n- first case\n- second case", fix: "Return the result.", class: "regression", why: "It breaks callers.", file: "src/lib.rs", line: 2, suggestion: { start: 2, end: 2, code: "fn b() -> R { a() }" } },
      { title: "c is slow", detail: "It walks the list twice.", class: null, severity: "low", file: "src/other.rs", line: 50 },
    ],
    recommendation: { text: "Fix 1, then merge.", commands: "fix 1, then merge" },
  } as unknown as SessionReport;
  const end = reviewKind.end(task, report, input);
  assert.ok(end.end === "outcome" && end.outcome === "replied");
  const reply = end.result.reply ?? "", pr = end.result.prReview;
  assert.ok(pr, "a review of a pull request has its pull request form");

  for (const [where, body] of [["comment", reply], ["review", pr.body]] as const) {
    assert.match(body, /Adds b, which calls a\.\n\nThanks someone/, `${where}: paragraphs survive and the mention pings nobody`);
    assert.doesNotMatch(body, /evil\.example|@someone/, `${where}: no outside link or mention`);
    assert.match(body, /\[ours\]\(https:\/\/github\.com\/acme\/app\/pull\/1\)/, `${where}: a link under the repo's owner stays`);
    assert.match(body, /<details><summary>.+<\/summary>\n\n- the callers of a\n- the empty input\n\n<\/details>/, `${where}: what was checked is folded`);
    assert.match(body.split("\n").at(-1) ?? "", /^Recommendation: /, `${where}: the recommendation is last`);
    assert.match(body, /It walks the list twice\./, `${where}: a finding outside the diff stays in the body`);
    assert.ok(body.indexOf("b drops the result") < body.indexOf("c is slow"), `${where}: blocking findings come first`);
  }
  assert.match(reply, /When a fails, b goes on\.\n\n- first case\n- second case/, "the comment holds every finding with its list");

  assert.equal(pr.comments.length, 1, "only the finding the diff holds is inline");
  const [inline] = pr.comments;
  assert.ok(inline && inline.path === "src/lib.rs" && inline.line === 2);
  assert.match(inline.body, /When a fails, b goes on\.\n\n- first case\n- second case/);
  assert.match(inline.body, /```suggestion\nfn b\(\) -> R \{ a\(\) \}\n```/, "the suggestion is a suggested change");
  assert.doesNotMatch(pr.body, /When a fails/, "the body points at the inline finding instead of repeating it");
  assert.equal(pr.head, HEAD);
});

test("a repo's review format moves findings out of inline comments, drops suggestions, low findings and the checked section, and keeps the rest", () => {
  loadOwners(() => ({ rows: [{ name: "app", owner: "acme" }], home: "acme" }));
  const report = {
    outcome: "replied", summary: "Adds b.", checked: "- the callers of a",
    findings: [
      { title: "b drops the result of a", detail: "When a fails, b goes on.", class: "regression", why: "It breaks callers.", file: "src/lib.rs", line: 2, suggestion: { start: 2, end: 2, code: "fn b() -> R { a() }" } },
      { title: "b could be inlined", detail: "Minor.", class: null, severity: "low", file: "src/lib.rs", line: 2 },
    ],
    recommendation: { text: "Fix 1, then merge.", commands: "fix 1, then merge" },
  } as unknown as SessionReport;
  const end = reviewKind.end(task, report, input);
  assert.ok(end.end === "outcome" && end.outcome === "replied");
  const pr = reviewOnPr(task, end.result, diff, { ...DEFAULT_REVIEW_FORMAT, inline: false, suggestions: false, minSeverity: "medium", checked: false });
  assert.ok(pr);
  assert.equal(pr.comments.length, 0, "no inline comment");
  assert.match(pr.body, /When a fails, b goes on\./, "the blocking finding is in the body");
  assert.doesNotMatch(pr.body, /fn b\(\) -> R/, "no suggested change");
  assert.doesNotMatch(pr.body, /could be inlined/, "the low finding is left out");
  assert.match(pr.body, /not listed: 1\./, "and counted");
  assert.doesNotMatch(pr.body, /<details>/, "no checked section");
  assert.match(pr.body.split("\n").at(-1) ?? "", /^Recommendation: /, "the recommendation is still last");
  const high = reviewOnPr(task, end.result, diff, { ...DEFAULT_REVIEW_FORMAT, minSeverity: "high" });
  assert.ok(high && high.comments.some((c) => /b drops the result/.test(c.body)), "a blocking finding is posted whatever the lowest severity");
});
