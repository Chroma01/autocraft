// The check of a car in the build pods: whom it takes out, what waits for it, and that it lands and stops nothing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Reach } from "../src/train/ask.ts";
import { checkJob } from "../src/train/car-blame.ts";
import { CAR_CHECK, notAsked, signatureOf, type Found } from "../src/train/car-check-rules.ts";
import { decide, jobKey, watchedOuts } from "../src/train/decide.ts";
import type { Rows } from "../src/train/io.ts";
import type { Action, Answer, Attempt, Car, Commit, Entry, Job, PrRead, Snapshot, Tip, Train, Verdict } from "../src/train/types.ts";
import { pick } from "./sim/newtrain/faults.ts";
import { run } from "./sim/newtrain/run.ts";
import { SCRATCH } from "./scratch.ts";

const MIN = 60_000, NOW = 1_000 * MIN;
const known = <T>(value: T): Answer<T> => ({ is: "known", value });
const commit = (sha: string): Commit => ({ sha, tree: `tree-${sha}` });
const entry = (id: number, more: Partial<Entry> = {}): Entry => ({
  id, pr: 100 + id, sha: `sha${id}`, seq: id, admittedAt: NOW - 90 * MIN, approval: { by: "ann", at: NOW - 90 * MIN, how: "merge" }, needsPin: null, state: "riding", carId: "1", rode: true, out: null, cleared: [], ...more,
});
const read = (id: number): PrRead => ({
  at: NOW, state: "open", draft: false, base: "main", head: `sha${id}`, hold: null, changesRequested: null, approval: "stands", newerApproval: null, commitExists: known(true), inDefault: known(false),
});
const car = (id: string, members: number[], below: Car | null = null): Car => ({
  id, kind: "train", parent: below?.id ?? null, members, tip: commit(`car${id}`), createdAt: NOW - 60 * MIN, replaces: null, on: below?.tip.sha ?? "main0", sync: null, pin: null, base: below?.tip ?? commit("main0"), state: "testing", endCause: null,
});
type State = "success" | "running" | string[];
/** A car's commit: without a pull request, or with one whose check "test" stands so. */
const tip = (sha: string, state: State | null): Tip => {
  const attempt: Attempt = { n: 1, startedAt: NOW - 20 * MIN, endedAt: state === "running" ? null : NOW - MIN, state: Array.isArray(state) ? "failed" : (state ?? "running"), failure: Array.isArray(state) ? known({ stage: "tests", tests: state, complete: true }) : null };
  return { ...commit(sha), pull: known(state === null ? null : { number: 900, state: "open", openedAt: NOW - 30 * MIN, lacked: known("nothing") }), checks: known(state === null ? [] : [{ name: "test", app: "ci", attempts: [attempt] }]), conflict: known(false), behind: known("nothing") };
};
const LINT: Found = { step: "lint", file: "src/a.rs", line: 7, name: "E0308", text: "error[E0308]: mismatched types\n --> src/a.rs:7:5" };
const FMT: Found = { step: "fmt", file: "src/b.rs", line: 3, name: "", text: "-fn  b()\n+fn b()" };
const checked = (sha: string, failed: Found[] | null, on = "main0"): Job => ({ key: `check ${sha}`, requestedAt: NOW - 30 * MIN, kind: "car check", input: { sha, on }, result: failed && { ran: ["fmt", "lint", "tests"], failed, task: 5 } });
const verdict = (sha: string, entries: number[], found: Found, more: Partial<Verdict> = {}): Verdict => ({ sha, signature: signatureOf([found]), cause: "entry", entries, confidence: 0.95, reason: `#${100 + (entries[0] ?? 0)}: it did it`, source: "model", at: NOW - MIN, ...more });
const asked = (sha: string, found: Found[], more: Partial<Job> = {}): Job => {
  const input = { sha, signature: signatureOf(found), check: CAR_CHECK };
  return { key: jobKey({ kind: "diagnosis", input }), requestedAt: NOW - MIN, kind: "diagnosis", input, result: null, ...more } as Job;
};

/** A line of cars, each with two entries of its own: car 1 has the entries 1 and 2, car 2 has 3 and 4. */
function line(states: (State | null)[], mode: Train["carCheck"] | null, more: Partial<Snapshot> = {}): Snapshot {
  const cars: Car[] = [];
  states.forEach((_, i) => cars.push(car(String(i + 1), [2 * i + 1, 2 * i + 2], cars.at(-1) ?? null)));
  const entries = [...cars.flatMap((one) => one.members.map((id) => entry(id, { carId: one.id }))), ...(more.entries ?? [])];
  return {
    train: { version: 7, format: 1, paused: false, losses: 0, branch: "main", depth: 2, carSize: 25, expected: [{ name: "test", app: "ci", usualMs: 60 * MIN }], strict: known(false), dailyLimit: null, ...(mode && { carCheck: mode }) },
    weights: {}, culprits: [], tips: states.map((state, i) => tip(`car${i + 1}`, state)), verdicts: [], jobs: [], waits: [], told: [], head: known(commit("main0")), rooted: known(true), landedToday: 0, leftovers: [],
    ...more, cars, entries, prs: Object.fromEntries(entries.map((one) => [one.id, known(read(one.id))])),
  };
}
const all = <K extends Action["do"]>(s: Snapshot, kind: K) => decide(s, NOW).filter((one): one is Extract<Action, { do: K }> => one.do === kind);
const outs = (s: Snapshot) => all(s, "out").map((one) => one.entry);
const opened = (s: Snapshot) => all(s, "open").map((one) => one.car);
const jobs = (s: Snapshot, kind: Job["kind"]) => all(s, "job").flatMap(({ job }) => (job.kind === kind ? [job] : []));

test("without the setting nothing is asked and nothing found counts", () => {
  const plain = line(["running", null], null), found = { jobs: [checked("car1", [LINT])], verdicts: [verdict("car1", [1], LINT)] };
  assert.deepEqual(jobs(plain, "car check"), []);
  assert.deepEqual(decide(line(["running", null], null, found), NOW), decide(plain, NOW));
});

test("watched, only a car that has opened is checked, and what is found takes nobody out and holds nothing back", () => {
  assert.deepEqual(jobs(line(["running", null], "watch"), "car check").map(({ input }) => input), [{ sha: "car1", on: "main0" }]);
  const s = line([null], "watch", { jobs: [checked("car1", [FMT, LINT])], verdicts: [verdict("car1", [1], FMT)] });
  assert.deepEqual([outs(s), opened(s)], [[], ["1"]]);
});

test("the line holds one car more, which is checked at once and opens only when a run is free, checked or not", () => {
  const waiting = { entries: [entry(9, { state: "waiting", carId: null })] };
  assert.equal(jobs(line(["running", "running"], "watch", waiting), "build").length, 0);
  assert.equal(jobs(line(["running", "running"], "on", waiting), "build").length, 1);
  assert.equal(jobs(line(["running", "running", null], "on", waiting), "build").length, 0);
  const s = line(["running", "running", null], "on");
  assert.deepEqual([opened(s), jobs(s, "car check").map(({ input }) => input)], [[], [{ sha: "car1", on: "main0" }, { sha: "car2", on: "car1" }, { sha: "car3", on: "car2" }]]);
  assert.deepEqual(opened(line(["running", null], "on", { jobs: [checked("car2", null, "car1")] })), ["2"]);
});

test("a car with a proven failure waits while the model may still say whose it is, and opens when it cannot or gives no answer", () => {
  const s = line(["running", null], "on", { jobs: [checked("car2", [LINT], "car1")] });
  assert.deepEqual([opened(s), jobs(s, "diagnosis").length], [[], 1]);
  const after = (blame: Job, verdicts: Verdict[] = []) => opened(line(["running", null], "on", { jobs: [checked("car2", [LINT], "car1"), blame], verdicts }));
  assert.deepEqual(after(asked("car2", [LINT])), []);
  assert.deepEqual(after(asked("car2", [LINT], { requestedAt: NOW - 25 * MIN })), ["2"]);
  assert.deepEqual(after(asked("car2", [LINT], { result: "verdict written" }), [verdict("car2", [3], LINT, { confidence: 0.6 })]), ["2"]);
});

test("whoever is named goes out as a culprit with the place and the error, and a car that has not opened is replaced", () => {
  const s = line(["running", null], "on", { jobs: [checked("car2", [LINT], "car1"), asked("car2", [LINT], { result: "verdict written" })], verdicts: [verdict("car2", [3], LINT)] });
  const [out] = all(s, "out"), [told] = all(s, "tell");
  assert.deepEqual([out?.entry, out?.exit.reason, told?.row.pr, opened(s)], [3, "culprit", 103, []]);
  assert.match(told!.row.body, /src\/a\.rs:7[^]*mismatched types/);
  assert.equal(out!.exit.evidence.split("\n").at(-1), "#103: it did it (confidence 0.95)");
  assert.deepEqual(jobs(s, "build").map(({ input }) => "entries" in input && input.entries), [[4]]);
});

test("a failure that the car below or the default branch has too is nobody's", () => {
  const named = (more: Partial<Snapshot>, found = LINT) => outs(line(["running", "running"], "on", { verdicts: [verdict("car2", [3], found)], ...more, jobs: [checked("car2", [found], "car1"), ...(more.jobs ?? [])] }));
  assert.deepEqual(named({}), [3]);
  assert.deepEqual(named({ jobs: [checked("car1", [{ ...LINT, line: 9 }])] }), []);
  const broken: Found = { step: "tests", file: "src/a.rs", line: null, name: "some-crate a::works", text: "panicked" };
  const s = line(["running"], "on", { jobs: [checked("car1", [broken])], verdicts: [verdict("car1", [1], broken)] });
  assert.deepEqual([outs(s), outs({ ...s, tips: [...s.tips, tip("main0", ["some-crate a::works"])] })], [[1], []]);
});

test("a check that is wrong lands nothing, and takes nobody out of a car that passes on GitHub", () => {
  const fine = line(["running"], "on", { jobs: [checked("car1", [])] });
  assert.deepEqual(all(fine, "merge"), []);
  const wrong = line(["success"], "on", { jobs: [checked("car1", [LINT])], verdicts: [verdict("car1", [1], LINT)] });
  assert.deepEqual([outs(wrong), all(wrong, "merge").length], [[], 1]);
});

test("nothing waits for the blame of a car whose run on GitHub is over, since nobody is asked for it", () => {
  const s = line([["some-crate a::works"], null], "on", { jobs: [checked("car1", [LINT])] });
  assert.deepEqual([jobs(s, "diagnosis").filter(({ input }) => "check" in input && input.check === CAR_CHECK), opened(s)], [[], ["2"]]);
});

test("watched, the model is asked also when GitHub's run of the car is over, and where it is not asked the log can say why", () => {
  const found = { jobs: [checked("car1", [LINT])] }, asks = (s: Snapshot) => jobs(s, "diagnosis").filter(({ input }) => "check" in input && input.check === CAR_CHECK).length;
  const why = (s: Snapshot) => notAsked(s, decide(s, NOW), NOW).map((one) => one.sha);
  for (const state of [["some-crate a::works"], "success", "running"] as const) {
    const s = line([typeof state === "string" ? state : [...state]], "watch", found);
    assert.deepEqual([asks(s), why(s), outs(s)], [1, [], []], String(state));
  }
  const over = line([["some-crate a::works"]], "on", found), gone = line(["running"], "watch", { jobs: [checked("old", [LINT])] });
  assert.deepEqual([asks(over), why(over), asks(gone), why(gone)], [0, ["car1"], 0, ["old"]]);
});

test("tests of one name in two crates are two failures, and a log of GitHub's that gives no crate may mean either", () => {
  const broken = (crate: string): Found => ({ step: "tests", file: "src/a.rs", line: null, name: `${crate} tests::roundtrip`, text: "panicked" });
  const named = (below: Found[], tips: Tip[] = []) => { const s = line(["running", "running"], "on", { jobs: [checked("car1", below), checked("car2", [broken("b")], "car1")], verdicts: [verdict("car2", [3], broken("b"))] }); return outs({ ...s, tips: [...s.tips, ...tips] }); };
  assert.deepEqual([named([broken("a")]), named([broken("b")])], [[3], []]);
  assert.deepEqual(["a tests::roundtrip", "b tests::roundtrip", "tests::roundtrip"].map((test) => named([], [tip("main0", [test])])), [[3], [], []]);
  const back = (test: string) => all(line(["running"], "on", {
    culprits: [entry(8, { state: "out", carId: null, out: { reason: "culprit", evidence: "x", failure: { sha: "old", signature: `test\n${test}`, source: "model" } } })], jobs: [checked("car1", [broken("b")])],
  }), "admit again").length;
  assert.deepEqual(["a tests::roundtrip", "b tests::roundtrip", "tests::roundtrip"].map(back), [0, 1, 1]);
});

test("a lint error in a file that the default branch's own run names too is nobody's", () => {
  const broken = (file: string): Tip => {
    const one = tip("main0", ["x"]), checks = one.checks.is === "known" ? one.checks.value : [];
    return { ...one, checks: known(checks.map((check) => ({ ...check, attempts: check.attempts.map((attempt) => ({ ...attempt, failure: known({ stage: "build" as const, tests: [`${file}: error[E0308]: mismatched types`], complete: false }) })) }))) };
  };
  const s = (file: string) => line(["running"], "on", { jobs: [checked("car1", [LINT])], verdicts: [verdict("car1", [1], LINT)], tips: [tip("car1", "running"), broken(file)] });
  assert.deepEqual([outs(s("src/a.rs")), outs(s("src/other.rs"))], [[], [1]]);
});

test("a verdict on a car that is gone counts only for an entry that rides on the same code", () => {
  const built = (tree: string): Job => ({ key: "b", requestedAt: NOW - 50 * MIN, kind: "build", input: { on: "main0", sync: null, entries: [1, 2, 8], probe: null, resolutions: [] },
    result: { tip: commit("old"), base: { sha: "main0", tree }, sync: null, pin: null, placed: [1, 2, 8], contained: [], conflicts: [] } });
  const s = (tree: string) => line(["running"], "on", { jobs: [built(tree), checked("old", [LINT])], verdicts: [verdict("old", [1], LINT)] });
  assert.deepEqual([outs(s("tree-main0")), outs(s("another"))], [[1], []]);
});

test("when the failure is still there without the entry it took out, that one comes back and nobody else goes", () => {
  const failure = { sha: "old", signature: signatureOf([FMT]), source: "check" as const };
  const s = line(["running"], "on", {
    culprits: [entry(8, { state: "out", carId: null, out: { reason: "culprit", evidence: "x", failure } })],
    jobs: [checked("car1", [FMT])], verdicts: [verdict("old", [8], FMT, { at: NOW - 40 * MIN }), verdict("car1", [1], FMT)],
  });
  assert.deepEqual([all(s, "admit again").map((one) => one.culprit), outs(s)], [[8], []]);
  // It comes back as well when the failure is not shown to be the other car's own.
  const others: Job = { key: "c", requestedAt: NOW - 30 * MIN, kind: "car check", input: { sha: "car1", on: "main0" }, result: { ran: ["fmt"], failed: [], others: [FMT], task: 5 } };
  assert.equal(all({ ...s, jobs: [others] }, "admit again").length, 1);
});

test("whom GitHub's checks took out comes back when the pods find the same test broken without it, unless the commit below fails it too", () => {
  const broken: Found = { step: "tests", file: "src/a.rs", line: null, name: "some-crate a::works", text: "panicked" };
  const back = (result: { failed: Found[]; others?: Found[] }, mode: Train["carCheck"] = "on") => all(line(["running"], mode, {
    culprits: [entry(8, { state: "out", carId: null, out: { reason: "culprit", evidence: "x", failure: { sha: "old", signature: "test\nsome-crate a::works", source: "model" } } })],
    jobs: [{ key: "c", requestedAt: NOW - 30 * MIN, kind: "car check", input: { sha: "car1", on: "main0" }, result: { ran: ["tests"], task: 5, ...result } }],
  }), "admit again").length;
  assert.deepEqual([back({ failed: [broken] }), back({ failed: [], others: [broken] }), back({ failed: [broken] }, "watch")], [1, 0, 0]);
});

test("what a pull request wrote into a failure stays inside the code block of the comment that says it is back", () => {
  const evil: Found = { ...LINT, file: "src/a.rs", name: "```\n@everyone ![x](http://x)" };
  const s = line(["running"], "on", {
    culprits: [entry(8, { state: "out", carId: null, out: { reason: "culprit", evidence: "x", failure: { sha: "old", signature: signatureOf([evil]), source: "model" } } })],
    jobs: [checked("car1", [evil])],
  });
  const { body } = all(s, "tell").find(({ row }) => row.pr === 108)!.row;
  assert.match(body, /^[^`]*\n```text\n[^`]*@everyone[^`]*\n```$/);
});

test("watched, the log names whom the rules would take out, and nobody whom only the verdict names", () => {
  const s = (more: Partial<Snapshot>) => watchedOuts(line(["running", "running"], "watch", { jobs: [checked("car1", []), checked("car2", [LINT], "car1")], verdicts: [verdict("car2", [3], LINT)], ...more }), NOW).map(({ entry }) => entry.pr);
  assert.deepEqual(s({}), [103]);
  assert.deepEqual(s({ jobs: [checked("car1", [LINT]), checked("car2", [LINT], "car1")] }), []);
});

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "car-check-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("git names the only entry that changed a file that is not formatted, and nobody when another one of the line changed it too", async () => {
  const env = { ...process.env, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.com" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const save = (files: string[], text: string) => { for (const file of files) writeFileSync(join(dir, file), text); git("add", "."); git("commit", "-qm", text); return git("rev-parse", "HEAD"); };
  git("init", "-qb", "main");
  const main = save(["a.rs", "b.rs", "c.rs"], Array.from({ length: 30 }, (_, i) => `${i}\n`).join(""));
  const lines = (at: number, text: string) => Array.from({ length: 30 }, (_, i) => (i === at ? `${text}\n` : `${i}\n`)).join("");
  const pr = (files: string[], at: number) => { git("checkout", "-q", main); return save(files, lines(at, "changed")); };
  const heads = [pr(["a.rs"], 2), pr(["a.rs", "b.rs"], 25), pr(["c.rs"], 10)];
  git("checkout", "-q", main);
  const tips = heads.map((head) => { git("merge", "-q", "--no-ff", "-m", "car", head); return git("rev-parse", "HEAD"); });
  // Car 1 holds the first PR, car 2 the two others.
  const below = { ...car("1", [1]), on: main, tip: commit(tips[0]!) }, top = { ...car("2", [2, 3], below), tip: commit(tips[2]!) };
  const rows = { repo: "app", cars: [below, top], entries: heads.map((sha, i) => entry(i + 1, { sha })), culprits: [], jobs: [], verdicts: [], train: { carCheck: "on" } } as unknown as Rows;
  const reach = { git: { repo: "app", have: async (shas: string[]) => new Map(shas.map((sha) => [sha, known(true)])), git: { must: async (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }) } } } as unknown as Reach;
  const job = { key: "k", requestedAt: 0, kind: "car check", input: { sha: tips[2]!, on: tips[0]! }, result: null } as const;
  const test = (file: string): Found => ({ step: "tests", file, line: null, name: `${file} works`, text: "" });
  const failed = [...["a.rs", "b.rs", "z.rs"].map((file) => ({ ...FMT, file })), test("c.rs"), test("z.rs")];
  const done = await checkJob(reach, rows, job, async () => known({ ran: ["fmt", "tests"], failed, task: 5 }));
  assert.ok(done.is === "known");
  const said = done.value.flatMap((one) => (one.is === "verdict" ? [one.verdict] : []));
  assert.deepEqual(said.map((one) => [one.entries, one.signature]), [[[2], signatureOf([{ ...FMT, file: "b.rs" }])]]);
  const stored = done.value.flatMap((one) => (one.is === "job" && typeof one.result === "object" && "failed" in one.result ? one.result.failed : []));
  assert.deepEqual(stored.filter((one) => one.step === "tests").map((one) => one.file), ["c.rs"]);

  // With other rules of the formatter, or another edition, whoever changed a file has not broken it.
  for (const file of ["rustfmt.toml", "Cargo.toml"]) {
    const rules = pr([file], 1);
    git("checkout", "-q", tips[2]!);
    git("merge", "-q", "--no-ff", "-m", "car", rules);
    const last = git("rev-parse", "HEAD"), wider = { ...rows, cars: [below, { ...top, members: [2, 3, 4], tip: commit(last) }], entries: [...rows.entries, entry(4, { sha: rules })] };
    const again = await checkJob(reach, wider, { ...job, input: { sha: last, on: tips[0]! } }, async () => known({ ran: ["fmt"], failed, task: 6 }));
    assert.deepEqual(again.is === "known" && again.value.map((one) => one.is), ["job"], file);
  }
});

for (let seed = 1; seed <= 6; seed++)
  test(`a day with every fault and a check that is right, slow, lost or wrong, seed ${seed}`, () => assert.deepEqual(run({ seed, prs: 60, faults: pick("all"), scale: 1, carCheck: "on" }).broken, []));
