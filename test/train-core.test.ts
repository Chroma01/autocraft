// The merge train's rules. Each test builds what one step knows, and looks at what decide does with it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readChecks } from "../src/train/checks.ts";
import { decide, jobKey } from "../src/train/decide.ts";
import { FOR_GOOD, MISSING, due, tried, unanswered } from "../src/train/retry.ts";
import type { Action, Answer, Attempt, Built, Car, Check, Commit, Entry, Failure, Job, Own, PrRead, Snapshot, Tip, Verdict, Wait } from "../src/train/types.ts";
import type { Rows } from "../src/train/io.ts";
import { Running } from "../src/train/running.ts";

const MIN = 60_000;
const NOW = 1_000 * MIN;
const known = <T>(value: T): Answer<T> => ({ is: "known", value });
const unknown = { is: "unknown", why: "timeout" } as const;
const commit = (sha: string): Commit => ({ sha, tree: `tree-${sha}` });

// ---- one check, attempt by attempt; each ends a minute after the other, the last one a minute ago ----
type Run = "ok" | "runs" | "missing" | "skipped" | "cancelled" | "setup" | "build" | "unread" | string[];
function check(name: string, ...runs: Run[]): Check[] {
  if (runs[0] === "missing") return [];
  const attempts = runs.map((run, i): Attempt => {
    const endedAt = NOW - (runs.length - i) * MIN;
    const base = { n: i + 1, startedAt: endedAt - MIN, endedAt, failure: null };
    if (run === "ok") return { ...base, state: "success" };
    if (run === "runs") return { ...base, state: "running", endedAt: null };
    if (run === "skipped" || run === "cancelled") return { ...base, state: run };
    if (run === "unread") return { ...base, state: "failed", failure: unknown };
    const failure: Failure = Array.isArray(run) ? { stage: "tests", tests: run, complete: true } : { stage: run === "setup" ? "setup" : "build", tests: [], complete: false };
    return { ...base, state: "failed", failure: known(failure) };
  });
  return [{ name, app: "ci", attempts }];
}

function tip(sha: string, checks: Check[], more: Partial<Tip> = {}): Tip {
  const pull = known({ number: 900, state: "open" as const, openedAt: NOW - 60 * MIN, lacked: known("nothing" as const) });
  return { ...commit(sha), pull, checks: known(checks), conflict: known(false), behind: known("nothing"), ...more };
}

function entry(id: number, more: Partial<Entry> = {}): Entry {
  return {
    id, pr: 100 + id, sha: `sha${id}`, seq: id, admittedAt: NOW - 60 * MIN, approval: { by: "ann", at: NOW - 60 * MIN, how: "merge" },
    needsPin: null, state: "riding", carId: "1.1", rode: more.state !== "waiting", out: null, cleared: [], ...more,
  };
}

function read(id: number, more: Partial<PrRead> = {}): PrRead {
  return {
    at: NOW, state: "open", draft: false, base: "main", head: `sha${id}`, hold: null, changesRequested: null, approval: "stands",
    newerApproval: null, commitExists: known(true), inDefault: known(false), ...more,
  };
}

function car(id: string, members: number[], sha: string, more: Partial<Car> = {}): Car {
  return {
    id, kind: "train", parent: null, members, tip: commit(sha), createdAt: NOW - 60 * MIN, replaces: null, on: "main0", sync: null, pin: null,
    base: commit("main0"), state: "testing", endCause: null, ...more,
  };
}

function snapshot(more: Partial<Snapshot> = {}): Snapshot {
  const entries = more.entries ?? [];
  return {
    train: {
      version: 7, format: 1, paused: false, losses: 0, branch: "main", depth: 2, carSize: 1000,
      expected: [{ name: "test", app: "ci", usualMs: 60 * MIN }], strict: known(false), dailyLimit: null,
    },
    weights: {}, culprits: [], cars: [], tips: [], verdicts: [], jobs: [], waits: [], told: [], head: known(commit("main0")), rooted: known(true),
    landedToday: 0, leftovers: [], prs: Object.fromEntries(entries.map((one) => [one.id, known(read(one.id))])), ...more, entries,
  };
}

/** One car of `count` entries whose check "test" ran as given. */
function oneCar(count: number, runs: Run[], more: Partial<Snapshot> = {}): Snapshot {
  const ids = Array.from({ length: count }, (_, i) => i + 1);
  return snapshot({ entries: ids.map((id) => entry(id)), cars: [car("1.1", ids, "car1")], ...more, tips: [tip("car1", check("test", ...runs)), ...(more.tips ?? [])] });
}

/** The tip with its attempts ended so many minutes ago. */
function endedAgo(one: Tip, ...minutes: number[]): Tip {
  const attempts = one.checks.is === "known" ? (one.checks.value[0]?.attempts ?? []) : [];
  minutes.forEach((ago, i) => Object.assign(attempts[i] ?? {}, { endedAt: NOW - ago * MIN }));
  return one;
}

// ---- a store and a builder, just enough to go on from a step ----

/** Every build places all it has room for. The commit is named after what is in it. */
function finishJobs(s: Snapshot): Snapshot {
  const jobs = s.jobs.map((job) => {
    if (job.kind !== "build" || job.result) return job;
    const { on, sync, probe, again } = job.input;
    const entries = job.input.entries.slice(0, job.input.max);
    const sha = [on, sync, ...entries, probe, again ?? null].filter((part) => part !== null).join("+");
    const base = sync ? commit(`${on}+${sync}`) : commit(on);
    const result: Built = { tip: probe === null ? commit(sha) : { sha, tree: commit(on).tree }, base, sync: sync ? commit(sync) : null, pin: null, placed: entries, contained: [], conflicts: [] };
    return { ...job, result };
  });
  return { ...s, jobs };
}

function apply(old: Snapshot, acts: Action[]): Snapshot {
  const s = structuredClone(old);
  const all = [...s.entries, ...s.culprits];
  const set = (id: number, state: Entry["state"], carId: string | null = null) => all.filter((one) => one.id === id).forEach((one) => Object.assign(one, { state, carId, rode: one.rode || state === "riding" }));
  const cars = (ids: string[]) => s.cars.filter((one) => ids.includes(one.id));
  s.train.version++;
  for (const act of acts) {
    if ("wait" in act && act.wait && act.do !== "answered" && act.do !== "tell")
      s.waits = [...s.waits.filter((one) => one.what !== act.wait), tried(s.waits.find((one) => one.what === act.wait), act.wait, NOW)];
    if (act.do === "answered") s.waits = s.waits.filter((one) => one.what !== act.wait);
    if (act.do === "tell") s.told.push(act.row.key);
    if (act.do === "tell") for (const wait of s.waits) if (wait.what === act.wait) wait.toldAt = NOW;
    if (act.do === "job") s.jobs.push(act.job);
    if (act.do === "verdict") s.verdicts.push(act.verdict);
    if (act.do === "landed outside") set(act.entry, "landed");
    if (act.do === "out") {
      set(act.entry, "out");
      for (const one of all) if (one.id === act.entry) one.out = act.exit;
    }
    if (act.do === "admit again") s.culprits = s.culprits.filter((one) => one.id !== act.culprit);
    if (act.do === "car state") for (const one of cars([act.car])) one.state = act.to;
    if (act.do === "landed") {
      for (const one of cars(act.cars)) one.members.forEach((id) => set(id, "landed"));
      s.cars = s.cars.filter((one) => !act.cars.includes(one.id));
      s.train.losses = 0;
    }
    if (act.do === "cars") {
      s.cars = [...s.cars.filter((one) => !act.retire.some((gone) => gone.car === one.id)), ...act.insert];
      act.waiting.forEach((id) => set(id, "waiting"));
      for (const one of act.insert) one.members.forEach((id) => set(id, "riding", one.id));
      for (const one of act.insert) if (!s.tips.some((have) => have.sha === one.tip.sha)) s.tips.push({ ...tip("", []), ...one.tip, pull: known(null) });
      s.train.losses += act.losses;
    }
  }
  return s;
}

/** The same rows with no answer from outside to anything. */
function blind(s: Snapshot): Snapshot {
  const none = (record: object) => Object.fromEntries(Object.keys(record).map((key) => [key, unknown]));
  const tips = s.tips.map((one) => ({ ...one, pull: unknown, checks: unknown, conflict: unknown, behind: unknown, inDefault: unknown }));
  return { ...s, train: { ...s.train, strict: unknown }, tips, prs: none(s.prs), head: unknown, rooted: unknown };
}

/** The actions, after two checks: without answers nothing happens, and the same facts do not give them again once they are written. */
function step(s: Snapshot): Action[] {
  const acts = decide(s, NOW);
  // A conflict nobody can resolve is the answer of a job, and still known.
  const blindActs = decide(blind(s), NOW).filter((act) => !(act.do === "out" && act.exit.reason === "conflict"));
  assert.deepEqual(blindActs.filter((act) => !["wait", "tell", "answered", "job"].includes(act.do)), []);
  const answered = pick(acts, "answered").map((act) => act.wait);
  assert.deepEqual(acts.filter((act) => act.do !== "answered" && "wait" in act && answered.includes(act.wait ?? "")), []);
  const name = (act: Action) => JSON.stringify({ ...act, why: "", insert: "insert" in act ? act.insert.map((one) => one.tip) : [] });
  const again = decide(apply(s, acts), NOW).map(name);
  assert.deepEqual(acts.map(name).filter((act) => again.includes(act)), []);
  return acts;
}
/** Steps until a line of cars changes, with every build done at once. */
function untilCars(start: Snapshot): Action & { do: "cars" } {
  let s = start;
  for (let i = 0; i < 6; i++) {
    const acts = step(s);
    const found = acts.find((act) => act.do === "cars");
    if (found) return found;
    s = finishJobs(apply(s, acts));
  }
  return assert.fail("no car was made");
}
/** The same, and on until every entry rides: the first change of the line, which alone replaces cars, and the line as it is then. */
function untilAllRide(start: Snapshot): { first: Action & { do: "cars" }; line: Car[] } {
  let s = start, first: (Action & { do: "cars" }) | undefined, replaced = 0;
  for (let i = 0; i < 12; i++) {
    const acts = step(s);
    first ??= acts.find((act) => act.do === "cars");
    replaced += pick(acts, "cars").filter(({ retire }) => s.cars.some((one) => one.kind === "train" && retire.some((gone) => gone.car === one.id))).length;
    s = finishJobs(apply(s, acts));
    if (!first || s.entries.some((one) => one.state === "waiting")) continue;
    assert.equal(replaced, 1);
    return { first, line: s.cars.filter((one) => one.kind === "train") };
  }
  return assert.fail("an entry still waits");
}
const pick = <K extends Action["do"]>(acts: Action[], kind: K) => acts.filter((act): act is Action & { do: K } => act.do === kind);
const outs = (acts: Action[]) => pick(acts, "out").map((act) => [act.entry, act.exit.reason]);
const landings = (acts: Action[]) => pick(acts, "merge").map((act) => act.car);
const verdict = (sha: string, entries: number[], confidence = 0.9) =>
  ({ sha, signature: "test\nt1", cause: "entry", entries, confidence, reason: "it changed t1", source: "model", at: NOW }) as const;
/** The model has said that it does not know, so nobody waits for it. */
const unsure = (sha: string, signature = "test\nt1") => ({ ...verdict(sha, []), signature, cause: "unknown", confidence: 0 }) as const;
/** A run started by hand or by a push leaves nothing out, as a pull request's may. */
function full(one: Tip): Tip {
  if (one.checks.is === "known") for (const attempt of one.checks.value.flatMap((all) => all.attempts)) attempt.full = true;
  return one;
}
const byHand = (state: "open" | "closed") => known({ number: 0, state, openedAt: NOW - 60 * MIN, lacked: known("nothing" as const) });
const probeOf = (tree: string, checks: Check[], sha = "probe") => full(tip(sha, checks, { tree: `tree-${tree}`, pull: byHand("closed") }));
const probed = (...runs: Run[]) => probeOf("main0", check("test", ...runs));
const members = (act: Action & { do: "cars" }) => act.insert.map((one) => one.members);

test("each known reason takes the entry out, and the car is built again without it", () => {
  const reasons: [string, Partial<PrRead>][] = [
    ["held", { hold: { by: "bob", note: "wait" } }],
    ["closed", { state: "closed" }],
    ["draft", { draft: true }],
    ["changes requested", { changesRequested: { by: "bob", at: NOW } }],
    ["approval gone", { approval: "dismissed" }],
    ["base changed", { base: "next" }],
    ["superseded", { newerApproval: { sha: "new", containsThis: known(false) } }],
    ["superseded", { commitExists: known(false) }],
  ];
  for (const [reason, change] of reasons) {
    const s = oneCar(3, ["runs"]);
    s.prs[2] = known(read(2, change));
    assert.deepEqual(outs(step(s)), [[2, reason]]);
    const cars = untilCars(s);
    assert.deepEqual([cars.retire, members(cars), cars.losses], [[{ car: "1.1", cause: "member out" }], [[1, 3]], 1]);
  }
});

test("a conflict takes an entry out only when nothing can resolve it", () => {
  const input = { on: "main0", sync: null, entries: [1, 2], probe: null, resolutions: [] };
  const met = (personOnly: boolean): Built => ({ tip: commit("x"), base: commit("main0"), sync: null, pin: null, placed: [], contained: [], conflicts: [{ entry: 2, key: "k", personOnly }] });
  const s = (personOnly: boolean, resolved: boolean | null) =>
    snapshot({
      entries: [entry(2, { state: "waiting", carId: null })],
      jobs: [
        { kind: "build", key: "b", requestedAt: NOW, input, result: met(personOnly) },
        ...(resolved === null ? [] : [{ kind: "resolution", key: jobKey({ kind: "resolution", input: { entry: 2, key: "k" } }), requestedAt: NOW, input: { entry: 2, key: "k" }, result: { resolved, why: "both rewrote it" } } as const]),
      ],
    });
  assert.deepEqual(outs(step(s(true, null))), [[2, "conflict"]]);
  assert.deepEqual(outs(step(s(false, false))), [[2, "conflict"]]);
  assert.deepEqual(pick(step(s(false, null)), "job").map(({ job }) => job.kind), ["resolution"]);
  assert.deepEqual(pick(step(s(false, true)), "job").flatMap(({ job }) => (job.kind === "build" ? [job.input.resolutions] : [])), [["k"]]);
});

test("a conflict met on a car takes nobody out in the step that takes out the car's culprit", () => {
  const conflicts = [{ entry: 3, key: "k", personOnly: true }];
  const met: Job = {
    kind: "build", key: "b", requestedAt: NOW, input: { on: "car1", sync: null, entries: [3], probe: null, resolutions: [], max: 1000 },
    result: { tip: commit("b"), base: commit("car1"), sync: null, pin: null, placed: [], contained: [], conflicts },
  };
  const s = (verdicts: Verdict[]) => {
    const one = oneCar(2, [["t1"]], { jobs: [met], verdicts });
    one.entries.unshift(entry(3, { state: "waiting", carId: null }));
    one.prs[3] = known(read(3));
    return one;
  };
  assert.deepEqual(outs(step(s([]))), [[3, "conflict"]]);
  assert.deepEqual(outs(step(s([verdict("car1", [2])]))), [[2, "culprit"]]);
});

test("a conflict met beside an entry that is gone takes nobody out and holds nobody up; met without it, it counts", () => {
  for (const personOnly of [true, false]) {
    const build = (key: string, on: string, entries: number[], result: Partial<Built>): Job => ({
      kind: "build", key, requestedAt: NOW, input: { on, sync: null, entries, probe: null, resolutions: [], max: 1000 },
      result: { tip: commit(key), base: commit(on), sync: null, pin: null, placed: [], contained: [], conflicts: [], ...result },
    });
    const conflicts = [{ entry: 4, key: "k", personOnly }];
    const failed = { kind: "resolution", key: jobKey({ kind: "resolution", input: { entry: 4, key: "k" } }), requestedAt: NOW, input: { entry: 4, key: "k" }, result: { resolved: false, why: "both rewrote it" } } as const;
    const s = oneCar(2, ["runs"], { jobs: [build("late", "car1", [3, 4], { placed: [3], conflicts }), ...(personOnly ? [] : [failed])] });
    s.entries.push(entry(3, { state: "out", carId: null }), entry(4, { state: "waiting", carId: null }));
    s.prs[4] = known(read(4));
    // It rode, and waits again because a car below is replaced.
    const rides = structuredClone(s);
    Object.assign(rides.entries[3]!, { state: "riding", carId: "1.2" });
    rides.cars.push(car("1.2", [4], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
    rides.tips.push(tip("car2", check("test", "runs")));
    rides.prs[2] = known(read(2, { state: "closed" }));
    assert.deepEqual(untilAllRide(rides).line.map((one) => one.members), [[1], [4]]);
    const asked = (acts: Action[]) => pick(acts, "job").flatMap(({ job }) => (job.kind === "build" ? [[job.input.on, job.input.entries]] : []));
    assert.deepEqual([outs(step(s)), asked(step(s))], [[], [["car1", [4]]]]);
    // Of a commit that is gone nothing counts either.
    const old = structuredClone(s);
    old.jobs[0] = build("late", "gone", [4], { conflicts });
    assert.deepEqual(outs(step(old)), []);
    const met = structuredClone(s);
    met.jobs.push(build("again", "car1", [4], { conflicts }));
    assert.deepEqual(outs(step(met)), [[4, "conflict"]]);
  }
});

test("a conflict met on a car with an entry that is gone, in it or below it, takes nobody out and gets no session; one that landed is not gone", () => {
  const input = { entry: 4, key: "k" }, asked = { kind: "resolution", key: jobKey({ kind: "resolution", input }), requestedAt: NOW, input } as const;
  const met = (on: string, personOnly: boolean, answer: Job[], second: Partial<Entry>): Snapshot => {
    const result: Built = { tip: commit("met"), base: commit(on), sync: null, pin: null, placed: [], contained: [], conflicts: [{ ...input, personOnly }] };
    const s = oneCar(2, ["runs"], { jobs: [{ kind: "build", key: "late", requestedAt: NOW, input: { on, sync: null, entries: [4], probe: null, resolutions: [] }, result }, ...answer] });
    Object.assign(s.entries[1]!, second);
    s.entries.push(entry(3, { carId: "1.2" }), entry(4, { state: "waiting", carId: null }));
    for (const id of [3, 4]) s.prs[id] = known(read(id));
    s.cars.push(car("1.2", [3], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
    s.tips.push(tip("car2", check("test", "runs")));
    return s;
  };
  const failed = { ...asked, result: { resolved: false, why: "both rewrote it" } }, open = { ...asked, result: null };
  const sessions = (acts: Action[]) => pick(acts, "job").filter(({ job }) => job.kind === "resolution").length;
  const due = (s: Snapshot) => new Running({} as never, async () => unknown).due({ ...s, repo: "app", seenHead: "main0" } as unknown as Rows, [], new Map(), NOW).ready.filter((job) => job.kind === "resolution").length;
  for (const on of ["car1", "car2"]) {
    for (const [personOnly, answer] of [[true, []], [false, [failed]]] as const) {
      // PR 2 is found closed in this step, or went out in an earlier one while the car is still built again.
      const closing = met(on, personOnly, [...answer], {});
      closing.prs[2] = known(read(2, { state: "closed" }));
      assert.deepEqual(outs(step(closing)), [[2, "closed"]]);
      assert.deepEqual(outs(step(met(on, personOnly, [...answer], { state: "out", carId: null }))), []);
      assert.deepEqual(outs(step(met(on, personOnly, [...answer], { state: "landed", carId: null }))), [[4, "conflict"]]);
    }
    const gone = (...jobs: Job[]) => met(on, false, jobs, { state: "out", carId: null }), stays = (...jobs: Job[]) => met(on, false, jobs, {});
    assert.deepEqual([sessions(step(gone())), sessions(step(stays())), due(gone(open)), due(stays(open))], [0, 1, 0, 1]);
  }
});

test("nothing else on a PR touches its car: a push, older change requests, a newer approval on top, an unknown", () => {
  const harmless: Answer<PrRead>[] = [
    known(read(2, { head: "pushed" })),
    known(read(2, { changesRequested: { by: "bob", at: NOW - 90 * MIN } })),
    known(read(2, { newerApproval: { sha: "new", containsThis: known(true) } })),
    known(read(2, { newerApproval: { sha: "new", containsThis: unknown }, commitExists: unknown, inDefault: unknown })),
    unknown,
    { is: "refused", reason: "404" },
  ];
  for (const answer of harmless) {
    const s = oneCar(3, ["runs"]);
    s.prs[2] = answer;
    assert.deepEqual(step(s).filter((act) => act.do !== "wait"), []);
  }
});

test("a green car lands, and the highest green one carries the red and the running below it", () => {
  assert.deepEqual(landings(step(oneCar(2, ["ok"]))), ["1.1"]);
  for (const below of [["runs"], [["t1"], ["t1"]], ["missing"]] as Run[][]) {
    const s = oneCar(2, below);
    s.entries.push(entry(3, { carId: "1.2" }));
    s.prs[3] = known(read(3));
    s.cars.push(car("1.2", [3], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
    s.tips.push(tip("car2", check("test", "ok")));
    assert.deepEqual(landings(step(s)), ["1.2"]);
  }
});

test("a green car does not land while one of the five conditions is missing or unknown", () => {
  const bars: [string, (s: Snapshot) => void][] = [
    ["a check runs again", (s) => (s.tips = [tip("car1", check("test", "ok", "runs"))])],
    ["another app reports the check", (s) => (s.tips = [tip("car1", check("test", "ok").map((one) => ({ ...one, app: "bot" })))])],
    ["checks unknown", (s) => (s.tips = [tip("car1", [], { checks: unknown })])],
    ["no expected checks", (s) => (s.train.expected = [])],
    ["a member's read is unknown", (s) => (s.prs[2] = unknown)],
    ["a part of the read is unknown", (s) => (s.prs[2] = known(read(2, { newerApproval: { sha: "new", containsThis: unknown } })))],
    ["a member is held", (s) => (s.prs[2] = known(read(2, { hold: { by: "bob", note: "" } })))],
    ["the root is not known to be in the default branch", (s) => (s.rooted = unknown)],
    ["mergeability unknown", (s) => (s.tips = [tip("car1", check("test", "ok"), { conflict: unknown })])],
    ["paused", (s) => (s.train.paused = true)],
    ["daily limit", (s) => Object.assign(s.train, { dailyLimit: 0 })],
  ];
  for (const [why, change] of bars) {
    const s = oneCar(2, ["ok"]);
    change(s);
    assert.deepEqual(landings(step(s)), [], why);
  }
  const old = oneCar(2, ["ok"]);
  old.prs[2] = known(read(2, { at: NOW - 5 * MIN }));
  assert.deepEqual([landings(step(old)), pick(step(old), "read").map((act) => act.entries)], [[], [[2]]]);
});

test("a landing without an answer is settled by the pull request itself", () => {
  const landing = (pull: Tip["pull"], last: Wait["last"], change?: Partial<PrRead>) => {
    const s = oneCar(2, ["ok"], { cars: [car("1.1", [1, 2], "car1", { state: "landing" })] });
    s.tips = [tip("car1", check("test", "ok"), { pull })];
    s.waits = [unanswered(tried(undefined, "merge:1.1", NOW - 5 * MIN), last ?? { is: "unknown", text: "timeout" }, NOW - 5 * MIN)];
    if (change) s.prs[2] = known(read(2, change));
    return step(s).filter((act) => act.do !== "wait" && act.do !== "tell");
  };
  const pull = (state: "open" | "merged") => known({ number: 900, state, openedAt: NOW, lacked: known("nothing" as const) });
  assert.deepEqual(landing(pull("merged"), null).map((act) => act.do), ["landed"]);
  assert.deepEqual(landing(unknown, null), []);
  assert.deepEqual(landing(pull("open"), null).map((act) => act.do), ["merge"]);
  assert.deepEqual(landing(pull("open"), { is: "refused", text: "405" }).map((act) => act.do), ["car state"]);
  assert.deepEqual(landing(pull("open"), null, { draft: true }).map((act) => act.do), ["car state"]);
});

test("a run with a failure goes on to its end; the model is asked at the first failure", () => {
  const s = oneCar(3, [["t1"]], { verdicts: [verdict("car1", [2])] });
  s.train.expected.push({ name: "lint", app: "ci", usualMs: 60 * MIN });
  s.tips = [tip("car1", [...check("test", ["t1"]), ...check("lint", "runs")])];
  assert.deepEqual(step(s).map((act) => act.do === "job" && act.job.kind), ["diagnosis"]);
});

test("a confident verdict takes its entry out when the run has ended, unless the rerun is green or the base fails the same way", () => {
  assert.deepEqual(outs(step(oneCar(3, [["t1"]], { verdicts: [verdict("car1", [2])] }))), [[2, "culprit"]]);
  assert.deepEqual(outs(step(oneCar(3, [["t1"]], { verdicts: [verdict("car1", [2], 0.7)] }))), []);
  const cleared = oneCar(3, [["t1"]], { verdicts: [verdict("car1", [2])] });
  Object.assign(cleared.entries[1] ?? {}, { cleared: ["test\nt1"] });
  assert.deepEqual(outs(step(cleared)), []);
  cleared.verdicts = [{ ...verdict("car1", [2]), signature: "test\nt1\nt2" }];
  assert.deepEqual(outs(step(cleared)), []);
  cleared.tips = [tip("car1", check("test", ["t1", "t2"]))];
  assert.deepEqual(outs(step(cleared)), [[2, "culprit"]]);
  assert.deepEqual(outs(step(oneCar(3, [["t1"], "ok"], { verdicts: [verdict("car1", [2])] }))), []);
  assert.deepEqual(outs(step(oneCar(3, [["t1"], ["t1"]], { verdicts: [verdict("car1", [2])], tips: [probed(["t1"])] }))), []);
});

test("a car that has failed does not wait for a summary, only for the real jobs; its run is cancelled, and the failure then runs again", () => {
  const [one, two, gate] = ["ci / test 1/2", "ci / test 2/2", "ci / gate"];
  const queued = (name: string, n = 1): Check => ({ name, app: "ci", attempts: [{ n, state: "queued", startedAt: null, endedAt: null, failure: null }] });
  const said = (repeats: string[]) => {
    const past = check(gate, "build");
    for (const { failure } of past[0]!.attempts) if (failure?.is === "known") failure.value.repeats = repeats;
    return tip("past", past);
  };
  const red = check(one, ["t1"]);
  const signature = `${one}\nt1`;
  const start = (checks: Check[], ...past: Tip[]) => {
    const s = oneCar(3, [], { verdicts: [{ ...verdict("car1", [2]), signature }], tips: past });
    s.train.expected = [one, two, gate].map((name) => ({ name, app: "ci", usualMs: 60 * MIN }));
    s.tips[0] = tip("car1", checks);
    return s;
  };
  const out = (checks: Check[], ...past: Tip[]) => outs(step(start(checks, ...past)));
  const waits = [...red, ...check(two, "ok"), queued(gate)];
  assert.deepEqual(out(waits, said(["test"])), [[2, "culprit"]]);
  assert.deepEqual(out([...red, ...check(two, "ok")], said(["test"])), [[2, "culprit"]], "also before it has appeared");
  assert.deepEqual([out([...red, queued(two), queued(gate)], said(["test"])), out([...red, ...check(two, ["t2"], "runs"), queued(gate)], said(["test"]))], [[], []], "a real job goes on");
  assert.deepEqual([out(waits), out(waits, said([])), out(waits, said(["test"]), { ...said([]), sha: "past2" })], [[], [], []], "nothing proves that it is a summary");
  const green = step(start([...check(one, "ok"), ...check(two, "ok"), queued(gate)], said(["test"])));
  assert.deepEqual([landings(green), outs(green)], [[], []]);

  let s = start(waits, said(["test"]));
  const went = step(s);
  assert.deepEqual(pick(went, "rerun"), []);
  s = finishJobs(apply(s, went));
  s.culprits = s.entries.filter(({ state }) => state === "out");
  const replaced = step(s);
  assert.deepEqual([pick(replaced, "cars").flatMap(members), pick(replaced, "rerun")], [[[1, 3]], []], "GitHub would refuse a rerun beside the queued job");
  s = { ...apply(s, replaced), leftovers: ["car1"] };
  assert.deepEqual([pick(step(s), "cancel").map(({ sha }) => sha), pick(step(s), "rerun")], [["car1"], []]);
  const old = (last: Check) => ({ ...s, tips: s.tips.map((have) => (have.sha === "car1" ? tip("car1", [...red, ...check(two, "ok"), last]) : have)) });
  assert.deepEqual(pick(step(old(queued(gate, 2))), "cancel").map(({ sha }) => sha), ["car1"], "a summary of a rerun does not bring the failed job again");
  assert.deepEqual(pick(step(old(check(gate, "cancelled")[0]!)), "rerun").flatMap(({ checks }) => checks.map(({ name }) => name)), [one, gate]);
});

test("a failure that is proven is acted on while only a summary is queued, but nothing is rerun beside it", () => {
  const [one, gate] = ["test", "ci / gate"];
  const queued: Check = { name: gate, app: "ci", attempts: [{ n: 1, state: "queued", startedAt: null, endedAt: null, failure: null }] };
  const past = check(gate, "build");
  for (const { failure } of past[0]!.attempts) if (failure?.is === "known") failure.value.repeats = [one];
  const start = (runs: Run[], count = 4) => {
    const s = oneCar(count, runs, { verdicts: [unsure("car1")], tips: [probed("ok"), tip("past", past)] });
    s.train.expected = [one, gate].map((name) => ({ name, app: "ci", usualMs: 60 * MIN }));
    s.tips[0] = tip("car1", [...check(one, ...runs), queued]);
    return s;
  };
  // It failed twice and the base is fine: it is split, as it would be without the summary.
  assert.deepEqual(untilCars(start([["t1"], ["t1"]])).retire, [{ car: "1.1", cause: "split" }]);
  // It failed once: it must run again, which GitHub refuses beside the queued job, so the car waits as it did.
  assert.deepEqual([pick(step(start([["t1"]])), "rerun"), pick(step(start([["t1"]])), "cars")], [[], []]);
});

test("a base run that cannot be read proves nothing: nobody goes out, no probe starts, no landing ends", () => {
  const hidden = tip("probe", [], { tree: "tree-main0", checks: unknown });
  const acts = step(oneCar(1, [["t1"], ["t1"]], { verdicts: [verdict("car1", [1])], tips: [probed("ok"), { ...hidden, sha: "probe2" }] }));
  assert.deepEqual([outs(acts), pick(acts, "cars"), pick(acts, "wait").map((act) => act.wait)], [[], [], ["checks:probe2"]]);
  const landing = oneCar(1, [["t1"]], { cars: [car("1.1", [1], "car1", { state: "landing" })], tips: [hidden] });
  landing.waits = [tried(undefined, "merge:1.1", NOW)];
  assert.deepEqual(pick(step(landing), "car state"), []);
  // It is known not to be merged: it does not hold up the line for longer than one try.
  landing.waits = [];
  assert.deepEqual(pick(step(landing), "car state").map((act) => act.to), ["testing"]);
});

test("a late verdict on a retired car's commit takes the entry out of the car it rides now, unless that one stands on another base", () => {
  const late = (on: string, ...tips: Tip[]) => {
    const input = { on, sync: null, entries: [1, 2], probe: null, resolutions: [] };
    const result: Built = { tip: commit("old"), base: commit(on), sync: null, pin: null, placed: [1, 2], contained: [], conflicts: [] };
    const jobs: Job[] = [{ key: jobKey({ kind: "build", input }), requestedAt: NOW - 90 * MIN, kind: "build", input, result }];
    return outs(step(oneCar(3, ["runs"], { verdicts: [verdict("old", [2])], jobs, tips: [tip("old", check("test", ["t1"])), ...tips] })));
  };
  assert.deepEqual(late("main0"), [[2, "culprit"]]);
  // The default branch may have failed so under the old car, and was repaired since.
  assert.deepEqual(late("main-1", probed("ok")), []);
});

test("two changes that fail together: the one in the failed car goes out, the one in the car below rides on", () => {
  const s = snapshot({
    entries: [entry(1), entry(2, { carId: "1.2" }), entry(3, { carId: "1.2" })],
    cars: [car("1.1", [1], "car1"), car("1.2", [2, 3], "car2", { parent: "1.1", on: "car1", base: commit("car1") })],
    tips: [tip("car1", check("test", "runs")), tip("car2", check("test", ["t1"]))],
    jobs: [{ kind: "build", key: "b", requestedAt: NOW, input: { on: "car1", sync: null, entries: [2, 3], probe: null, resolutions: [], max: 1000 }, result: { tip: commit("car2"), base: commit("car1"), sync: null, pin: null, placed: [2, 3], contained: [], conflicts: [] } }],
    verdicts: [verdict("car2", [2, 1])],
  });
  const acts = step(s);
  assert.deepEqual(outs(acts), [[2, "culprit"]]);
  // Also once the failed car is gone.
  const cars = untilCars(s);
  assert.deepEqual([cars.retire, members(cars)], [[{ car: "1.2", cause: "member out" }], [[3]]]);
  assert.deepEqual(outs(step(finishJobs(apply(apply(s, acts), [cars])))), []);
  assert.deepEqual(outs(step({ ...s, verdicts: [verdict("car2", [1])] })), [[1, "culprit"]], "named alone, it goes out as before");
});

test("a car replaced because of the one below it leaves behind whom a verdict names, though its run has not ended", () => {
  const above = (...verdicts: Verdict[]) => {
    const s = oneCar(2, [["t1"]], { verdicts: [verdict("car1", [1]), ...verdicts], tips: [probed("ok"), tip("car2", [...check("test", "runs"), ...check("lint", ["t2"])])] });
    s.cars.push(car("1.2", [3, 4], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
    for (const id of [3, 4]) {
      s.entries.push(entry(id, { carId: "1.2" }));
      s.prs[id] = known(read(id));
    }
    let line = s;
    while (line.cars.length < 2 || line.cars.some(({ id }) => id === "1.2")) line = finishJobs(apply(line, step(line)));
    return line.cars.map(({ members }) => members);
  };
  const names = (...ids: number[]): Verdict => ({ ...verdict("car2", ids), signature: "lint\nt2" });
  assert.deepEqual(above(), [[2], [3, 4]]);
  assert.deepEqual(above(names(3)), [[2], [4]]);
  assert.deepEqual(above(names(3, 2)), [[2], [4]], "of two that clash, the one in the failed car");
  assert.deepEqual(above({ ...names(3), confidence: 0.6 }), [[2], [3, 4]]);
  assert.deepEqual(above({ ...names(3), sha: "old" }), [[2], [3, 4]], "named in a car that is gone, it keeps its place in one that does not fail");
});

test("an entry that a verdict names whose car is gone rides after those who waited then, unless the failure is not its own", () => {
  const input = { on: "main-1", sync: null, entries: [1, 2, 3], probe: null, resolutions: [] };
  const result: Built = { tip: commit("old"), base: commit("main-1"), sync: null, pin: null, placed: [1, 2, 3], contained: [], conflicts: [] };
  const jobs: Job[] = [{ key: jobKey({ kind: "build", input }), requestedAt: NOW - 90 * MIN, kind: "build", input, result }];
  const verdicts = [{ ...verdict("old", [2]), signature: "test\nt1\nt2", at: NOW - 30 * MIN }];
  let weights = {};
  const asked = (ids: number[], ...tips: Tip[]) => {
    const entries = ids.map((id) => entry(id, { state: "waiting", carId: null, admittedAt: id === 4 ? NOW - 5 * MIN : NOW - 100 * MIN }));
    const acts = step(snapshot({ entries, weights, jobs, verdicts, tips: [tip("old", check("test", ["t1", "t2"])), ...tips] }));
    assert.deepEqual(outs(acts), []);
    return pick(acts, "job").flatMap(({ job }) => (job.kind === "build" ? [job.input.entries] : []));
  };
  assert.deepEqual(asked([1, 2, 3, 4]), [[1, 3, 2, 4]]);
  assert.deepEqual(asked([1, 2, 3, 4], probeOf("main-1", check("test", ["t1"]))), [[1, 3, 2, 4]], "the code under the car had only one of the failures");
  assert.deepEqual(asked([2, 4]), [[2, 4]]);
  assert.deepEqual(asked([1, 2, 3, 4], probed(["t1", "t2"])), [[1, 2, 3, 4]], "the default branch fails so too");
  weights = { 104: 10 };
  assert.deepEqual(asked([2, 4]), [[4, 2]], "it passes nobody who goes before it anyway");
});

test("a red car without a verdict: run again, then test the base alone, and wait for the model at most 20 min", () => {
  const acts = step(oneCar(3, [["t1"]]));
  assert.deepEqual([pick(acts, "rerun").map((act) => act.sha), outs(acts), pick(acts, "cars")], [["car1"], [], []]);
  const again = oneCar(3, [["t1"], ["t1"]]);
  assert.deepEqual(pick(step(again), "job").map(({ job }) => job.kind), ["diagnosis"]);
  const input = { sha: "car1", signature: "test\nt1", check: "test" };
  again.jobs = [{ kind: "diagnosis", key: jobKey({ kind: "diagnosis", input }), requestedAt: NOW - 21 * MIN, input, result: null }];
  const cars = untilCars(again);
  assert.deepEqual([cars.retire, cars.insert.map((one) => [one.kind, one.on, one.members])], [[], [["probe", "main0", []]]]);
});

test("a red base: nobody goes out, a person is told once, and the car lands with the failures the base has", () => {
  const tests = step(oneCar(3, [["t1"], ["t1"]], { tips: [probed(["t1", "t2"])] }));
  assert.deepEqual([pick(tests, "merge").map((act) => act.over), pick(tests, "tell").length], [[["test"]], 1]);
  const build = step(oneCar(3, ["build", "build"], { verdicts: [unsure("car1", "test\n(build)")], tips: [probed("build")] }));
  assert.deepEqual([outs(build), landings(build), pick(build, "tell").length], [[], [], 1]);
  // A build that names no error cannot be compared with a base that does not build either, so the model may still name the PR.
  const named = { ...verdict("car1", [2]), signature: "test\n(build)" };
  assert.deepEqual(outs(step(oneCar(3, ["build", "build"], { verdicts: [named], tips: [probed("build")] }))), [[2, "culprit"]]);
  // The default branch may run the job on other machines, which GitHub puts into its name. Only a run of the branch itself counts so.
  const onOther = (base: Tip, more: Check[] = [], wants: string[] = []) => {
    const s = oneCar(3, [["t1"], ["t1"]], { tips: [{ ...base, checks: known([...(base.checks.is === "known" ? base.checks.value : []).map((one) => ({ ...one, name: "test (own)" })), ...more]) }] });
    const named = (name: string) => (name === "test" ? "test (ubuntu-24.04)" : name);
    s.train.expected = s.train.expected.map((one) => ({ ...one, name: named(one.name) }));
    s.train.expected.push(...wants.map((name) => ({ ...s.train.expected[0]!, name, maySkip: true })));
    s.tips = s.tips.map((one, i) => (i === 0 && one.checks.is === "known" ? { ...one, checks: known(one.checks.value.map((check) => ({ ...check, name: named(check.name) }))) } : one));
    return landings(step(s));
  };
  const own = full(probed(["t1"]));
  const byPull = structuredClone(own);
  if (byPull.checks.is === "known") for (const { attempts } of byPull.checks.value) for (const attempt of attempts) delete attempt.full;
  const as = (tip: Tip, name: string) => (tip.checks.is === "known" ? tip.checks.value.map((one) => ({ ...one, name })) : []);
  assert.deepEqual([onOther(own), onOther(byPull), onOther(own, as(own, "test (third)"))], [["1.1"], [], []]);
  // Nor does it count when it could be the job on another system, or when the job itself ran there and passed.
  assert.deepEqual([onOther(own, [], ["test (windows-latest)"]), onOther(own, as(full(probed("ok")), "test (ubuntu-24.04)"))], [[], []]);
  // It never stands for a check of the car.
  const want = { ...snapshot({}).train, expected: [{ name: "test (ubuntu-24.04)", app: as(own, "x")[0]!.app, usualMs: MIN }] };
  assert.equal(readChecks(as(full(probed("ok")), "test (own)"), null, want, new Map(), NOW, () => false).passes, false);
  // A flaky test of the base that passed when it ran again is no part of the baseline.
  assert.deepEqual(landings(step(oneCar(3, [["t1"], ["t1"]], { tips: [probed(["t1"], "ok")] }))), []);
  // Of two runs of the same code the one that ended last counts, in whatever order they are read.
  const twice = (older: Run, newer: Run) => [endedAgo(probed(newer), 5), { ...endedAgo(probed(older), 50), sha: "probe2" }];
  for (const tips of [twice(["t1"], "ok"), twice(["t1"], "ok").reverse()]) assert.deepEqual(landings(step(oneCar(3, [["t1"], ["t1"]], { tips }))), []);
  assert.deepEqual(landings(step(oneCar(3, [["t1"], ["t1"]], { tips: twice("ok", ["t1"]) }))), ["1.1"]);
});

test("a job that stopped before its last test never passes by the baseline, gives none, and blames nobody", () => {
  const stopped = (one: Tip) => {
    for (const { failure } of one.checks.is === "known" ? one.checks.value.flatMap((all) => all.attempts) : []) if (failure?.is === "known") failure.value.complete = false;
    return one;
  };
  const [carRun, baseRun] = [() => tip("car1", check("test", ["t1"], ["t1"])), () => probed(["t1"])];
  for (const tips of [[stopped(carRun()), baseRun()], [carRun(), stopped(baseRun())]]) {
    const acts = step({ ...oneCar(1, []), tips });
    assert.deepEqual([landings(acts), outs(acts), pick(acts, "cars"), pick(acts, "tell").length], [[], [], [], 1]);
  }
  // The base may have stopped before t2, so t2 is not proven to be the car's own.
  const other = { ...oneCar(1, [], { verdicts: [unsure("car1", "test\nt2")] }), tips: [tip("car1", check("test", ["t2"], ["t2"])), stopped(baseRun())] };
  assert.deepEqual([outs(step(other)), pick(step(other), "rerun").length], [[], 1]);
});

test("a job that only repeats how others ended is judged by those", () => {
  const passes = (tests: string[], repeats: string[], ...more: Check[]) => {
    const checks = check("ci / test 1/2 (linux)", tests);
    const gate = check("ci / gate", "build");
    for (const { attempts } of gate) for (const attempt of attempts) attempt.failure = known({ stage: "build", tests: [], complete: false, repeats });
    const train = { ...snapshot({}).train, expected: ["ci / gate", "ci / test 1/2 (linux)"].map((name) => ({ name, app: checks[0]!.app, usualMs: MIN })) };
    return readChecks([...gate, ...checks, ...more], null, train, new Map([["ci / test 1/2 (linux)\nt1", true]]), NOW, () => false).passes;
  };
  assert.deepEqual([passes(["t1"], ["test"]), passes(["t1"], ["test 1/2 (linux)"])], [true, true]);
  assert.deepEqual([passes(["t1", "t2"], ["test"]), passes(["t1"], ["test"], ...check("ci / lint", "build"))], [false, false]);
  // It names something that no broken job is: an error of its own, or a job that is not read yet.
  assert.deepEqual([passes(["t1"], []), passes(["t1"], ["docs"]), passes(["t1"], ["test", "test 2/2 (linux)"])], [false, false, false]);
});

test("a failure beside one of the baseline still counts, and is the car's own", () => {
  const s = oneCar(4, [["t1", "t2"], ["t1", "t2"]], { verdicts: [unsure("car1", "test\nt2")], tips: [probed(["t1"])] });
  assert.deepEqual(landings(step(s)), []);
  assert.deepEqual(untilCars(s).retire, [{ car: "1.1", cause: "split" }]);
});

test("a green base: the car is split, and the upper half keeps its commit", () => {
  const s = oneCar(4, [["t1"], ["t1"]], { verdicts: [unsure("car1")], tips: [probed("ok")] });
  const cars = untilCars(s);
  assert.deepEqual([cars.retire, members(cars), cars.losses], [[{ car: "1.1", cause: "split" }], [[1, 2], [3, 4]], 0]);
  const [low, up] = cars.insert;
  // The proof stays with the commit: it is no word against anybody.
  const split = decide(finishJobs(apply(s, step(s))), NOW);
  assert.deepEqual(pick(split, "verdict").map(({ verdict: one }) => [one.sha, one.source, one.confidence]), [["car1", "probe", 0], ["main0+1+2", "probe", 0]]);
  // So a lower half that fails the same way is halved at once, and one that fails in another way is not.
  const below = (test: string) => {
    const next = apply(finishJobs(apply(s, step(s))), split);
    next.tips = [...next.tips.filter((one) => !["probe", "main0+1+2"].includes(one.sha)), tip("main0+1+2", check("test", [test], [test]))];
    next.verdicts.push(unsure("main0+1+2", `test\n${test}`));
    return untilCars(next).insert.map((one) => [one.kind, one.members]);
  };
  assert.deepEqual([below("t1"), below("t2")], [[["train", [1]], ["train", [2]], ["train", [3, 4]]], [["probe", []]]]);
  assert.deepEqual([up?.tip.sha, up?.parent, up?.on], ["car1", low?.id, low?.tip.sha]);
  // One of two landed by hand: it is still in the commit, so the other is not the only suspect.
  const two = oneCar(2, [["t1"], ["t1"]], { verdicts: [unsure("car1")], tips: [probed("ok")] });
  Object.assign(two.entries[0] ?? {}, { state: "landed", carId: null });
  assert.deepEqual([outs(step(two)), members(untilCars(two))], [[], [[1], [2]]]);
});

/** A red car of `count` on what landed as "low", whose commit conflicts with the head: each half of a split car has a pin commit. */
test("a lower half that conflicts with the car below has the whole built again there, not on the default branch's head", () => {
  const s = oneCar(1, ["ok"], { head: known(commit("main1")), verdicts: [unsure("car2"), { ...unsure("car2"), cause: "entry", source: "probe" }] });
  s.entries.push(entry(2, { carId: "1.2" }), entry(3, { carId: "1.2" }));
  for (const id of [2, 3]) s.prs[id] = known(read(id));
  s.cars.push(car("1.2", [2, 3], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
  s.tips.push(tip("car2", check("test", ["t1"], ["t1"])));
  // The car below has passed and is not to land yet.
  s.prs[1] = unknown;
  const met = finishJobs(apply(s, step(s)));
  for (const job of met.jobs) if (job.kind === "build" && job.result) Object.assign(job.result, { placed: [], conflicts: [{ entry: 2, key: "k", personOnly: false }] });
  const asked = pick(step(met), "job").flatMap(({ job }) => (job.kind === "build" ? [[job.input.on, job.input.sync, job.input.entries]] : []));
  assert.deepEqual([asked, untilCars(met).retire], [[["car1", null, [2, 3]]], [{ car: "1.2", cause: "split" }]]);
});

function conflicting(count: number, low: Run[], more: Partial<Snapshot> = {}): Snapshot {
  const proof = { ...unsure("car1"), cause: "entry", source: "probe" } as const;
  const s = oneCar(count, [["t1"], ["t1"]], { verdicts: [unsure("car1"), proof], head: known(commit("main1")), ...more, tips: [tip("low", check("test", ...low))] });
  Object.assign(s.cars[0] ?? {}, { parent: "1.0", on: "low", base: commit("low") });
  Object.assign(s.tips[0] ?? {}, { conflict: known(true) });
  return s;
}

test("a car whose PR was turned to another branch neither lands nor counts by its runs, and is replaced by another commit each time", () => {
  for (const run of ["ok", ["t1"]] as Run[]) {
    const s = oneCar(1, [run]);
    const turned = (sha: string) => { const { pull } = s.tips.find((one) => one.sha === sha)!; if (pull.is === "known" && pull.value) Object.assign(pull.value, { turned: true, lacked: known("content") }); };
    turned("car1");
    const first = untilCars(s);
    assert.deepEqual([pick(step(s), "merge"), first.retire.map((one) => one.car), members(first)], [[], ["1.1"], [[1]]]);
    const next = apply(s, [first]), sha = first.insert[0]!.tip.sha;
    Object.assign(s, next, { tips: [tip(sha, check("test", run))] });
    turned(sha);
    // Made in the same minute as this one, or later.
    s.cars[0]!.createdAt = NOW + MIN;
    const second = untilCars(s).insert[0]!.tip.sha;
    assert.equal(new Set(["car1", sha, second]).size, 3);
  }
});

test("a car whose PR was turned waits while a conflicting car below it is halved, for it cannot be built on that one", () => {
  const s = conflicting(2, ["ok"]);
  s.entries.push(entry(5, { carId: "1.2" }));
  s.prs[5] = known(read(5));
  s.cars.push(car("1.2", [5], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
  const above = tip("car2", check("test", "runs"));
  if (above.pull.is === "known" && above.pull.value) Object.assign(above.pull.value, { turned: true, lacked: known("content") });
  s.tips.push(above);
  assert.deepEqual(untilCars(s).retire[0], { car: "1.1", cause: "split" });
  // Red too, and nobody knows yet what the car below fails by.
  s.train.expected.push({ name: "lint", app: "ci", usualMs: 60 * MIN });
  for (const [sha, lint] of [["car1", "runs"], ["car2", "ok"]] as const) Object.assign(s.tips.find((one) => one.sha === sha)!, { checks: known([...check("test", ["t1"]), ...check("lint", lint)]) });
  assert.deepEqual(pick(step(s), "job").filter(({ job }) => job.kind === "build"), []);
});

test("a red car that conflicts with the default branch is halved without another run, once what stood below it was fine", () => {
  const s = conflicting(4, ["ok"]);
  const cars = untilCars(s);
  assert.deepEqual([cars.retire, members(cars)], [[{ car: "1.1", cause: "split" }], [[1, 2], [3, 4]]]);
  assert.deepEqual(cars.insert.map((one) => [one.on, one.parent, one.tip.sha]), [["main1", null, "main1+1+2"], ["main1+1+2", cars.insert[0]?.id, "car1"]]);
  // The lower half fails: the upper one is no reason to build anything before it is known why.
  const next = apply(s, [cars]);
  Object.assign(next.tips.find((one) => one.sha === "main1+1+2") ?? {}, tip("main1+1+2", check("test", ["t1"])));
  assert.deepEqual([...new Set(step(next).map((act) => act.do))].filter((act) => ["cars", "open"].includes(act)), []);
  assert.deepEqual(pick(step(next), "job").filter(({ job }) => job.kind === "build"), []);
  // Below it stands a car that passes and may not land yet: the halves stand on that one, with the head merged in.
  const above = conflicting(4, ["ok"]);
  above.train.paused = true;
  above.entries.push(entry(5, { carId: "1.0" }));
  above.prs[5] = known(read(5));
  above.cars.unshift(car("1.0", [5], "low"));
  assert.deepEqual(untilCars(above).insert.map((one) => [one.on, one.sync?.sha, one.members]), [["low", "main1", [1, 2]], ["low+main1+1+2", undefined, [3, 4]]]);
});

test("a red car that conflicts is built again on the head when its failure is not proven, one PR is left, one went out, or a car above passes", () => {
  const rebuilt = (s: Snapshot) => {
    const { first, line } = untilAllRide(s);
    assert.deepEqual([first.retire[0], line[0]?.on], [{ car: "1.1", cause: "conflict" }, "main1"]);
    return line.map((one) => one.members);
  };
  assert.deepEqual(rebuilt(conflicting(4, ["ok"], { verdicts: [unsure("car1")] })), [[1, 2, 3, 4]]);
  assert.deepEqual(rebuilt(conflicting(1, ["ok"])), [[1]]);
  const gone = conflicting(4, ["ok"]);
  Object.assign(gone.entries[2] ?? {}, { state: "out", carId: null });
  assert.deepEqual(rebuilt(gone), [[1, 2, 4]]);
  const fixed = conflicting(4, ["ok"]);
  fixed.entries.push(entry(5, { carId: "1.2" }));
  fixed.prs[5] = known(read(5));
  fixed.cars.push(car("1.2", [5], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
  fixed.tips.push(tip("car2", check("test", "ok"), { conflict: known(true) }));
  assert.deepEqual(rebuilt(fixed), [[1, 2, 3, 4], [5]]);
});

test("in a strict repository a red car on passing cars is acted on, first by a probe of the head it merged in", () => {
  const s = oneCar(1, ["ok"], { head: known(commit("main1")), verdicts: [unsure("car2")] });
  s.train.strict = known(true);
  s.entries.push(entry(2, { carId: "1.2" }));
  s.prs[2] = known(read(2));
  s.cars.push(car("1.2", [2], "car2", { parent: "1.1", on: "car1", sync: commit("main1"), base: commit("car1+main1") }));
  s.tips = [tip("car1", check("test", "ok"), { behind: known("content") }), tip("car2", check("test", ["t1"], ["t1"]))];
  assert.deepEqual(untilCars(s).insert.map((one) => [one.kind, one.on]), [["probe", "main1"]]);
  s.tips.push(probeOf("main1", check("test", ["t1"])));
  assert.deepEqual(landings(step(s)), ["1.2"]);
  // The head is fine. Whether the car below fails together with it, or this car's entry fails, only their merge can tell.
  s.tips[2] = probeOf("main1", check("test", "ok"));
  assert.deepEqual(untilCars(s).insert.map((one) => [one.kind, one.on]), [["probe", "car1+main1"]]);
  const together = (...runs: Run[]) => ({ ...s, tips: [...s.tips, probeOf("car1+main1", check("test", ...runs), "probe2")] });
  assert.deepEqual(untilAllRide(together(["t1"])).line.map((one) => [one.on, one.members]), [["main1", [1]], ["main1+1", [2]]]);
  const own = together("ok");
  own.tips[1] = tip("car2", check("test", ["t1"], ["t1"], ["t1"]));
  endedAgo(own.tips[3]!, 1.5);
  assert.deepEqual(outs(step(own)), [[2, "culprit"]]);
});

test("a green base and one entry: it goes out by elimination, also when it was cleared", () => {
  const s = oneCar(1, [["t1"], ["t1"], ["t1"]], { verdicts: [unsure("car1")], tips: [endedAgo(probed("ok"), 1.5)] });
  Object.assign(s.entries[0] ?? {}, { cleared: ["test\nt1"] });
  assert.deepEqual(outs(step(s)), [[1, "culprit"]]);
  // It fails twice and then the base is fine: it has to fail once more, unless GitHub cannot run it again.
  const twice = oneCar(1, [["t1"], ["t1"]], { verdicts: [unsure("car1")], tips: [probed("ok")] });
  assert.deepEqual([outs(step(twice)), pick(step(twice), "rerun").length], [[], 1]);
  const refused = unanswered(tried(undefined, "rerun:car1", NOW - 5 * MIN), { is: "refused", text: `${FOR_GOOD}no Actions job` }, NOW - 5 * MIN);
  const once = oneCar(1, [["t1"]], { verdicts: [unsure("car1")], tips: [endedAgo(probed("ok"), 0.5)], waits: [refused] });
  assert.deepEqual(outs(step(once)), [[1, "culprit"]]);
});

test("a base result from before the failure proves nothing, nor does a setup that failed; an earlier car's failure counts", () => {
  const old = probed("ok");
  for (const attempt of old.checks.is === "known" ? old.checks.value.flatMap((one) => one.attempts) : []) attempt.endedAt = NOW - 100 * MIN;
  for (const base of [old, probed("setup")]) {
    const s = oneCar(1, [["t1"], ["t1"]], { verdicts: [unsure("car1")], tips: [base] });
    assert.deepEqual(outs(step(s)), []);
  }
  const input = { sha: "earlier", signature: "test\nt1", check: "test" };
  const jobs = [{ kind: "diagnosis", key: "d", requestedAt: NOW - 200 * MIN, input, result: "verdict written" } as const];
  assert.deepEqual(outs(step(oneCar(1, [["t1"], ["t1"]], { jobs, verdicts: [unsure("car1")], tips: [old] }))), [[1, "culprit"]]);
  const longAgo = jobs.map((job) => ({ ...job, requestedAt: NOW - 25 * 60 * MIN }));
  assert.deepEqual(outs(step(oneCar(1, [["t1"], ["t1"]], { jobs: longAgo, verdicts: [unsure("car1")], tips: [old] }))), []);
});

test("a setup that fails is tried again by the retry rule and takes nobody out", () => {
  const s = oneCar(1, ["setup", "setup"], { verdicts: [unsure("car1", "test\n(setup)")], tips: [probed("setup")] });
  const acts = step(s);
  assert.deepEqual([outs(acts), pick(acts, "rerun").map((act) => act.sha)], [[], ["car1"]]);
});

/** A red car of `count` whose log nobody could read, asked for since `since`. */
function unreadCar(count: number, since: number, base: Run[]): Snapshot {
  const s = oneCar(count, ["unread", "unread"], { tips: [probed(...base)] });
  s.waits = [{ ...tried(undefined, "log:car1:test:2", since), nextAt: NOW + MIN }];
  return s;
}

test("a failure whose log stays unread for 30 min goes the mechanical way, without the model", () => {
  const early = step(unreadCar(4, NOW - 10 * MIN, ["ok"]));
  assert.deepEqual(early, []);
  const late = unreadCar(4, NOW - 40 * MIN, []);
  late.waits = [{ ...tried(undefined, "log:car1:test:3", NOW - 40 * MIN), nextAt: NOW + MIN }];
  late.tips = [endedAgo(tip("car1", check("test", "unread", "unread", "unread")), 50, 30, 10), endedAgo(probed("ok", "ok"), 40, 20)];
  assert.deepEqual([pick(step(late), "job").map(({ job }) => job.kind), untilCars(late).retire], [["build"], [{ car: "1.1", cause: "split" }]]);
  const first = oneCar(4, ["unread"]);
  first.waits = [{ ...tried(undefined, "log:car1:test:1", NOW - 40 * MIN), nextAt: NOW + MIN }];
  assert.deepEqual(step(first).map((act) => act.do), ["rerun", "tell"]);
});

test("a failure whose log is not read never passes by a baseline, and gives none", () => {
  for (const base of [["t1"], "unread", "build"] as Run[]) {
    const acts = step(unreadCar(1, NOW - 40 * MIN, [base]));
    assert.deepEqual([landings(acts), outs(acts)], [[], []]);
  }
  assert.deepEqual(landings(step(oneCar(1, [["t1"], ["t1"]], { verdicts: [unsure("car1")], tips: [probed("unread")] }))), []);
});

test("a setup failure is the car's own only when the base was fine twice and the car failed again each time", () => {
  const s = (carAgo: number[], baseAgo: number[]) => {
    const cars = tip("car1", check("test", ...carAgo.map((): Run => "setup")));
    const base = probed(...baseAgo.map((): Run => "ok"));
    const start = oneCar(1, [], { verdicts: [unsure("car1", "test\n(setup)")] });
    return { ...start, tips: [endedAgo(cars, ...carAgo), endedAgo(base, ...baseAgo)] };
  };
  assert.deepEqual(outs(step(s([50, 30, 10], [40, 20]))), [[1, "culprit"]]);
  assert.deepEqual(outs(step(s([50, 10], [40, 20]))), []);
  const once = s([50, 10], [40]);
  assert.deepEqual([outs(step(once)), untilCars(once).insert.map((one) => one.kind)], [[], ["probe"]]);
  const named = oneCar(2, ["setup"], { verdicts: [{ ...verdict("car1", [2]), signature: "test\n(setup)" }] });
  assert.deepEqual(outs(step(named)), []);
  named.tips = [endedAgo(tip("car1", check("test", "setup", "setup", "setup")), 50, 30, 10), endedAgo(probed("ok", "ok"), 40, 20)];
  assert.deepEqual(outs(step(named)), [[2, "culprit"]]);
});

test("above a car that fails only for outside reasons, the next red car is acted on; it may hold the fix", () => {
  const s = oneCar(1, ["build", "build"], { verdicts: [unsure("car1", "test\n(build)"), unsure("car2")], tips: [probed("build")] });
  s.entries.push(entry(2, { carId: "1.2" }));
  s.prs[2] = known(read(2));
  s.cars.push(car("1.2", [2], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
  s.tips.push(tip("car2", check("test", ["t1"], ["t1"])));
  const acts = step(s);
  // The code under it does not build, so whether t1 fails there cannot be known: it is tried again, and nobody goes out.
  assert.deepEqual([pick(acts, "rerun").some((act) => act.sha === "car2"), outs(acts)], [true, []]);
});

test("a probe whose build fails is read, although its tests were skipped", () => {
  const s = oneCar(1, ["build", "build"], { cars: [car("1.1", [1], "car1"), car("1.3", [], "probe", { kind: "probe" })] });
  s.tips.push({ ...probed("build"), checks: known([...check("test", "build"), ...check("e2e", "skipped")]) });
  s.train.expected.push({ name: "e2e", app: "ci", usualMs: 60 * MIN });
  assert.deepEqual(pick(step(s), "cars").map((act) => act.retire), [[{ car: "1.3", cause: "probe read" }]]);
});

test("a pull request's run proves a test broken, but fine only with a full run of the default branch under the line", () => {
  // The same green run under a car: of a pull request it may have left t1 out, of a push or a probe it has not.
  const landed = tip("landed", check("test", "ok"), { tree: "tree-main0" });
  const on = (...tips: Tip[]) => oneCar(4, [["t1"], ["t1"]], { verdicts: [unsure("car1")], tips });
  assert.deepEqual(untilCars(on(landed)).insert.map((one) => one.kind), ["probe"]);
  assert.deepEqual(untilCars(on(full(structuredClone(landed)))).retire, [{ car: "1.1", cause: "split" }]);
  const red = step(on(tip("landed", check("test", ["t1"]), { tree: "tree-main0" })));
  assert.deepEqual(pick(red, "merge").map((act) => act.over), [["test"]]);
  // A failing full run and a green one of a pull request: the test was left out there.
  assert.deepEqual(landings(step(on(probed(["t1"]), landed))), ["1.1"]);

  const above = (...tips: Tip[]) => {
    const s = oneCar(1, ["ok"], { verdicts: [unsure("car2")], tips: [tip("car2", check("test", ["t1"], ["t1"])), ...tips] });
    s.train.dailyLimit = 0;
    for (const id of [2, 3]) Object.assign(s.prs, { [id]: known(read(id)) });
    s.entries.push(entry(2, { carId: "1.2" }), entry(3, { carId: "1.2" }));
    s.cars.push(car("1.2", [2, 3], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
    const { retire, insert } = untilCars(s);
    return [retire.map((one) => one.cause), insert.map((one) => [one.kind, one.on])];
  };
  assert.deepEqual(above(), [[], [["probe", "car1"]]]);
  assert.deepEqual(above(probed("ok"))[0], ["split"]);
  assert.deepEqual(above(endedAgo(probed("ok"), 100)), [[], [["probe", "car1"]]]);
});

test("a car passed over a failure lands on a moved head only while that head has the failure too; else the head is merged in and tested", () => {
  const moved = (run: Tip | null, own: Run[] = [["t1"], ["t1"]], waited = 0) => {
    const s = oneCar(2, own, { head: known(commit("main1")), tips: [probed(["t1"]), ...(run ? [run] : [])] });
    s.tips[0] = tip("car1", check("test", ...own), { behind: known("content") });
    if (waited) s.waits = [tried(undefined, "still:car1", NOW - waited * MIN)];
    return s;
  };
  const headRun = (...runs: Run[]) => probeOf("main1", check("test", ...runs), "main1");
  const synced = (s: Snapshot) => untilCars(s).insert.map((one) => [one.on, one.sync?.sha, one.members]);
  assert.deepEqual(landings(step(moved(headRun(["t1", "t2"])))), ["1.1"]);
  assert.deepEqual([landings(step(moved(headRun("ok")))), synced(moved(headRun("ok")))], [[], [["car1", "main1", []]]]);
  // Of two runs of the head's code the later one counts.
  const twice = (older: Run, newer: Run) => {
    const s = moved(endedAgo(headRun(older), 50));
    s.tips.push({ ...endedAgo(headRun(newer), 5), sha: "again" });
    return s;
  };
  assert.deepEqual([landings(step(twice(["t1"], "ok"))), synced(twice(["t1"], "ok")), landings(step(twice("ok", ["t1"])))], [[], [["car1", "main1", []]], ["1.1"]]);
  // Its run is to come, or did not reach the tests: the head is merged in and tested here meanwhile.
  for (const run of [null, headRun("runs"), headRun("setup"), tip("main1", check("test", ["t1"]))]) {
    assert.deepEqual(pick(step(moved(run)), "wait").map((act) => act.wait), ["still:car1"]);
    for (const waited of [0, 61]) assert.deepEqual([landings(step(moved(run, undefined, waited))), synced(moved(run, undefined, waited))], [[], [["car1", "main1", []]]]);
  }
  // Entries that wait come after the head, so that they cannot keep the car from landing: in a new car, and in one that is built again.
  const more = (s: Snapshot, ...ids: number[]) => { for (const id of ids) { s.entries.push(entry(id, { state: "waiting", carId: null })); s.prs[id] = known(read(id)); } return s; };
  assert.deepEqual(synced(more(moved(null), 3, 4)), [["car1", "main1", []]]);
  const again = more(moved(null), 3, 4);
  for (const one of again.entries.slice(2)) Object.assign(one, { state: "riding", carId: "1.2" });
  again.cars.push(car("1.2", [3, 4], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
  again.tips.push(tip("car2", check("test", "ok"), { behind: known("content") }));
  again.prs[4] = known(read(4, { state: "closed" }));
  assert.deepEqual(synced(again).map(([, sync, members]) => [sync, members]), [["main1", []], [undefined, [3]]]);
  // A car above that held the head alone is not built a second time: git would find nothing to merge.
  again.cars.push(car("1.3", [], "car3", { parent: "1.2", on: "car2", sync: commit("main1"), base: commit("car2+main1") }));
  again.tips.push(tip("car3", check("test", "runs")));
  assert.deepEqual(synced(again).map(([, sync, members]) => [sync, members]), [["main1", []], [undefined, [3]]]);
  // While one car tests a head alone, the entries come with the next head.
  const twiceMoved = more(moved(null), 3);
  twiceMoved.head = known(commit("main2"));
  twiceMoved.cars.push(car("1.2", [], "car2", { parent: "1.1", on: "car1", sync: commit("main1"), base: commit("car1+main1") }));
  twiceMoved.tips.push(tip("car2", check("test", "runs"), { behind: known("content") }));
  assert.deepEqual(synced(twiceMoved), [["car2", "main2", [3]]]);
  twiceMoved.entries.pop();
  assert.deepEqual(synced(twiceMoved), [["car2", "main2", []]]);
  // Nobody waits for it once a car above holds the head.
  const above = moved(null, undefined, 20);
  above.cars.push(car("1.2", [], "car2", { parent: "1.1", on: "car1", sync: commit("main1"), base: commit("car1+main1") }));
  above.tips.push(tip("car2", check("test", "runs")));
  assert.deepEqual(pick(step(above), "answered").map((act) => act.wait), ["still:car1"]);
  // A green car has nothing to pass over, and lands on any head.
  assert.deepEqual(landings(step(moved(null, ["ok"]))), ["1.1"]);
});

test("a car takes entries up to its size, and an older one above it keeps so many when it is built again", () => {
  const s = snapshot({ entries: [1, 2, 3].map((id) => entry(id, { state: "waiting", carId: null })) });
  s.train.carSize = 2;
  assert.deepEqual(untilCars(s).insert.map((one) => one.members), [[1, 2]]);
  const large = oneCar(5, ["runs"]);
  large.train.carSize = 2;
  large.prs[2] = known(read(2, { state: "closed" }));
  const { insert, waiting } = untilCars(large);
  assert.deepEqual([insert.map((one) => one.members), waiting], [[[1, 3]], [4, 5]]);
});

test("over a base that breaks earlier a failed test is tried a few times more, not for ever, and a person hears what is known", () => {
  const acts = (times: number) => step(oneCar(2, Array.from({ length: times }, () => ["t1"]), { verdicts: [unsure("car1")], tips: [probed("build")] }));
  assert.deepEqual([pick(acts(2), "rerun").length, pick(acts(9), "rerun").length, outs(acts(9))], [1, 0, []]);
  assert.match(pick(acts(9), "tell")[0]!.row.body, /breaks earlier/);
});

test("a red car above one that only the base explains gets its base tested, so that the line goes on", () => {
  const s = oneCar(1, [], { verdicts: [unsure("car1"), unsure("car2", "lint\nl1")] });
  s.train.expected.push({ name: "lint", app: "ci", usualMs: 60 * MIN });
  s.entries.push(entry(2, { carId: "1.2" }));
  s.prs[2] = known(read(2));
  s.cars.push(car("1.2", [2], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
  const broken = (...runs: string[][]) => {
    const all = check("lint", ...runs);
    for (const { failure } of all[0]!.attempts) if (failure?.is === "known") failure.value.stage = "build";
    return all;
  };
  // The base does not compile in l1. The run of the car on it left l1 out, so it is green there, which proves nothing.
  s.tips = [
    tip("car1", [...check("test", ["t1"], ["t1"], ["t1"], ["t1"]), ...check("lint", "ok")]), tip("car2", [...check("test", "ok"), ...broken(["l1"], ["l1"])]),
    probeOf("main0", [...check("test", "build"), ...broken(["l1"])]),
  ];
  assert.deepEqual(untilCars(s).insert.map((one) => [one.kind, one.on]), [["probe", "car1"]]);
});

test("a job that stops early on a failure of the default branch runs a few times more, until one run shows the rest", () => {
  const runsOf = (...runs: Run[]) => {
    const s = oneCar(2, runs, { tips: [probed(["t1"])], verdicts: [unsure("car1")] });
    // Only the last run went to its end when there are four.
    if (s.tips[0]!.checks.is === "known") for (const { n, failure } of s.tips[0]!.checks.value[0]!.attempts) if (n < 4 && failure?.is === "known") failure.value.complete = false;
    return step(s);
  };
  assert.deepEqual(pick(runsOf(["t1"], ["t1"]), "rerun").map((act) => act.checks), [[{ name: "test", attempt: 2 }]]);
  assert.deepEqual(landings(runsOf(["t1"], ["t1"], ["t1"], ["t1"])), ["1.1"]);
  assert.deepEqual(pick(runsOf(["t1"], ["t1"], ["t1"], ["t1"]), "rerun"), []);

  // The car's job ran to its end and the default branch's did not: that commit is tested alone, and the car does not run again.
  const early = (one: Tip) => { if (one.checks.is === "known") for (const { failure } of one.checks.value[0]!.attempts) if (failure?.is === "known") failure.value.complete = false; return one; };
  const push: Tip = { ...early(probed(["t1"])), sha: "main0", pull: known(null) };
  const base = (...more: Tip[]) => oneCar(2, [["t1"], ["t1"]], { tips: [push, ...more], verdicts: [unsure("car1")] });
  assert.deepEqual(untilCars(base()).insert.map((one) => [one.kind, one.on]), [["probe", "main0"]]);
  assert.deepEqual(pick(step(base()), "rerun"), []);
  assert.deepEqual(landings(step(base(probed(["t1"])))), ["1.1"]);
  // That run may stop early too.
  const again = base(early(probed(["t1"])));
  again.cars.push(car("1.3", [], "probe", { kind: "probe" }));
  assert.deepEqual(pick(step(again), "rerun").map((act) => act.checks), [[{ name: "test", attempt: 1 }]]);
});

test("a failure that the default branch has repaired since is no longer from outside: the line is judged on the repaired head", () => {
  const line = (base: Tip, ...tips: Tip[]) => {
    const s = oneCar(2, [["t1"], ["t1"]], { head: known(commit("main1")), verdicts: [unsure("car1"), unsure("car2")] });
    s.entries.push(entry(3, { carId: "1.2" }));
    s.prs[3] = known(read(3));
    s.cars.push(car("1.2", [3], "car2", { parent: "1.1", on: "car1", sync: commit("main1"), base: commit("car1+main1") }));
    s.tips.push(tip("car2", check("test", ["t1"], ["t1"])), base, ...tips);
    return s;
  };
  // The base stopped early, so no car passes by it, and what it names is from outside all the same.
  const incomplete = (one: Tip) => {
    if (one.checks.is === "known") for (const { failure } of one.checks.value[0]?.attempts ?? []) if (failure?.is === "known") failure.value.complete = false;
    return one;
  };
  const early = incomplete(probed(["t1"]));
  const newer = (...runs: Run[]) => probeOf("main1", check("test", ...runs), "probe1");
  assert.deepEqual(untilCars(line(early)).insert.map((one) => [one.kind, one.on]), [["probe", "main1"]]);
  const cars = untilAllRide(line(early, newer("ok")));
  assert.deepEqual([cars.first.retire[0], cars.line.map((one) => [one.on, one.members])], [{ car: "1.1", cause: "conflict" }, [["main1", [1, 2]], ["main1+1+2", [3]]]]);
  assert.deepEqual(pick(step(line(early, newer(["t1", "t2"]))), "cars"), []);
  // The old base broke before it came to the test: what the new head says counts all the same.
  assert.deepEqual(untilCars(line(probed("build"))).insert.map((one) => [one.kind, one.on]), [["probe", "main1"]]);
  assert.deepEqual(untilCars(line(probed("build"), newer("ok"))).retire[0], { car: "1.1", cause: "conflict" });
  // While the car below still runs nothing is built again.
  const runs = line(probed("build"), newer("ok"));
  runs.train.expected.push({ name: "lint", app: "ci", usualMs: 60 * MIN });
  runs.tips[0] = tip("car1", [...check("test", ["t1"], ["t1"]), ...check("lint", "runs")]);
  assert.deepEqual(pick(step(runs), "cars"), []);
  // The old base names it in a complete run: a car with the repaired head in it does not pass by that, only by a failure of the new one.
  const landsOver = (...runs: Run[]) => {
    const s = line(probed(["t1"]), newer(...runs));
    s.tips[0] = tip("car1", check("test", ["t1", "t3"], ["t1", "t3"]));
    return landings(step(s));
  };
  assert.deepEqual([landsOver("ok"), landsOver(["t1"])], [[], ["1.2"]]);
  // Nor while the new head has no answer of its own. When it stopped at t1, the complete run of the old one still tells that t1 is a test.
  assert.deepEqual(landsOver("setup"), []);
  const stopped = line(probed(["t1"]), incomplete(newer(["t1"])));
  stopped.tips[0] = tip("car1", check("test", ["t1", "t3"], ["t1", "t3"]));
  assert.deepEqual(landings(step(stopped)), ["1.2"]);
});

test("a probe with a workflow that nothing can start is read for the others, and is not made again", () => {
  const never = (kind: "open" | "rerun") => unanswered(tried(undefined, `${kind}:probe`, NOW - 5 * MIN), { is: "refused", text: `${FOR_GOOD}web.yml cannot be started by hand` }, NOW - 5 * MIN);
  const start = (failing: string, probe: Tip, live: boolean, waits: Wait[]) => {
    const s = oneCar(1, [], { verdicts: [unsure("car1", `${failing}\nt1`)], waits });
    s.train.expected.push({ name: "web", app: "ci", usualMs: 10 * MIN });
    s.tips = [tip("car1", ["test", "web"].flatMap((name) => (name === failing ? check(name, ["t1"], ["t1"], ["t1"]) : check(name, "ok")))), probe];
    if (live) s.cars.push(car("1.3", [], "probe", { kind: "probe" }));
    return s;
  };
  const half = (state: "open" | "closed") => ({ ...endedAgo(probed("ok"), 1.5), pull: byHand(state) });
  // Before the refusal the check that never appeared is started once more.
  assert.deepEqual(pick(step(start("web", half("open"), true, [])), "rerun").map((act) => act.checks), [[{ name: "web", attempt: 0 }]]);
  const acts = step(start("web", half("open"), true, [never("rerun")]));
  assert.deepEqual([pick(acts, "cars").map((act) => act.retire), pick(acts, "tell").length, outs(acts)], [[[{ car: "1.3", cause: "probe read" }]], 1, []]);
  // Read, it proves nothing about the check it could not run, and all about the other.
  assert.deepEqual(step(start("web", half("closed"), false, [])).map((act) => act.do === "job" && act.job.kind), ["diagnosis"]);
  assert.deepEqual(outs(step(start("test", half("closed"), false, []))), [[1, "culprit"]]);
  // Without a next step the line stands still, and a person hears it.
  const asked = start("web", half("closed"), false, []);
  const input = { sha: "car1", signature: "web\nt1", check: "web" };
  asked.jobs = [{ kind: "diagnosis", key: jobKey({ kind: "diagnosis", input }), requestedAt: NOW - 10 * MIN, input, result: "verdict written" }];
  // What a waiting entry conflicts with is no step for the red car.
  const conflict = { entry: 2, key: "k" }, key = jobKey({ kind: "resolution", input: conflict });
  const met: Built = { tip: commit("tried"), base: commit("main0"), sync: null, pin: null, placed: [], contained: [], conflicts: [{ ...conflict, personOnly: false }] };
  asked.entries.push(entry(2, { state: "waiting", carId: null }));
  asked.prs[2] = known(read(2));
  asked.jobs.push({ kind: "build", key: "b", requestedAt: NOW - 5 * MIN, input: { on: "car1", sync: null, entries: [2], probe: null, resolutions: [] }, result: met }, { kind: "resolution", key, requestedAt: NOW - 5 * MIN, input: conflict, result: null });
  asked.waits = [...asked.waits, { what: `job:${key}`, firstAt: NOW - 5 * MIN, tries: 0, nextAt: NOW + MIN, toldAt: null, last: null }];
  assert.deepEqual(pick(step(asked), "tell").map((act) => act.row.key), ["standstill:car1"]);
  // Nothing at all could be started: it stays while a car stands on its commit.
  const none = { ...tip("probe", [], { tree: "tree-main0" }), pull: known(null) };
  const stays = step(start("web", none, true, [never("open")]));
  assert.deepEqual([pick(stays, "cars"), pick(stays, "job").map(({ job }) => job.kind), pick(stays, "tell").length, outs(stays)], [[], ["diagnosis"], 1, []]);
  const alone = snapshot({ cars: [car("1.3", [], "probe", { kind: "probe" })], tips: [none], waits: [never("open")] });
  assert.deepEqual(pick(step(alone), "cars").map((act) => act.retire.length), [1]);
});

test("a base that broke before a check, in a run older than the check's failure, is tested once more, and then the line goes on", () => {
  for (const [leg, job] of [["test", "test"], ["test (1)", "test (${{ matrix.part }})"]] as const) {
    const signature = `${leg}\nt1`;
    const base = (sha: string, ago: number, ...checks: Check[]) => {
      const one = probeOf("main0", checks, sha);
      for (const attempt of checks.flatMap(({ attempts }) => attempts)) attempt.endedAt = NOW - ago * MIN;
      return one;
    };
    const start = (failures: number, ...tips: Tip[]) => {
      const s = oneCar(2, [], { verdicts: [unsure("car1", signature)] });
      s.train.expected = [{ name: leg, app: "ci", usualMs: 60 * MIN }];
      s.tips = [tip("car1", check(leg, ...Array.from({ length: failures }, () => ["t1"]))), ...tips];
      return s;
    };
    const broken = (sha: string, ago: number) => base(sha, ago, ...check("build", "build"), ...check(job, "skipped"));
    assert.deepEqual(untilCars(start(9, broken("old", 50))).insert.map((one) => [one.kind, one.on]), [["probe", "main0"]]);
    // Broken again: nobody can compare, which a person hears. No third run is asked for, and a waiting entry rides on top.
    const twice = start(9, broken("old", 50), broken("new", 0.5));
    const acts = step(twice);
    assert.deepEqual([pick(acts, "job").filter(({ job: one }) => one.kind === "build"), outs(acts)], [[], []]);
    assert.match(pick(acts, "tell")[0]!.row.body, /breaks earlier/);
    twice.entries.push(entry(3, { state: "waiting", carId: null }));
    twice.prs[3] = known(read(3));
    assert.deepEqual(members(untilCars(twice)), [[3]]);
    // Skipped with nothing broken before it, the check never runs there.
    const never = start(9, base("old", 50, ...check("build", "ok"), ...check(job, "skipped")));
    assert.deepEqual(pick(step(never), "job").filter(({ job: one }) => one.kind === "build"), []);
  }
});

test("a car that failed merged with newer commits of the default branch is made again on them, and compared with nothing", () => {
  type Lacked = "nothing" | "commits" | "content";
  const mixed = (runs: Run[], base: Run[], lacked: Answer<Lacked> = known("content")) => {
    const s = oneCar(2, runs, { head: known(commit("main1")), verdicts: [verdict("car1", [2])], tips: [probed(...base)] });
    s.tips[0] = tip("car1", check("test", ...runs), { pull: known({ number: 900, state: "open", openedAt: NOW - 60 * MIN, lacked }) });
    return s;
  };
  // The default branch broke meanwhile: t1 is fine under the car. Or it was repaired: t1 fails under the car, and the car lands nothing by that.
  for (const base of [["ok"], [["t1"]]] as Run[][]) {
    const s = mixed([["t1"], ["t1"]], base);
    const acts = step(s);
    assert.deepEqual([outs(acts), landings(acts), pick(acts, "rerun")], [[], [], []]);
    const cars = untilCars(s);
    assert.deepEqual([cars.retire, cars.insert.map((one) => [one.on, one.members])], [[{ car: "1.1", cause: "conflict" }], [["main1", [1, 2]]]]);
    const asked = step(mixed([["t1"], ["t1"]], base, unknown));
    assert.deepEqual(asked.map((act) => act.do === "wait" && act.wait), ["lacked:car1"]);
  }
  assert.deepEqual(landings(step(mixed(["ok"], ["ok"]))), ["1.1"]);
  assert.deepEqual(outs(step(mixed([["t1"], ["t1"]], ["ok"], known("commits")))), [[2, "culprit"]]);
  // Its failures are no baseline of its tree for the car that comes to stand on it.
  const next = oneCar(1, [["t1"], ["t1"]], { verdicts: [unsure("car1")] });
  next.tips.push({ ...mixed([["t1"]], ["ok"]).tips[0]!, sha: "landed", tree: "tree-main0" });
  assert.deepEqual([landings(step(next)), untilCars(next).insert.map((one) => one.kind)], [[], ["probe"]]);
});

test("a rerun that was started is left to finish after its PR went out, and brings the PR back when it passes", () => {
  const out = { reason: "culprit", evidence: "", failure: { sha: "old", signature: "test\nt1", source: "model" } } as const;
  const acts = (now: number, ...runs: Run[]) => {
    const old = tip("old", check("test", ...runs));
    if (old.checks.is === "known") for (const attempt of old.checks.value[0]?.attempts ?? []) attempt.startedAt = now - 2 * MIN;
    return step(snapshot({ culprits: [entry(9, { state: "out", carId: null, out })], leftovers: ["old"], tips: [old] })).map((act) => act.do);
  };
  assert.deepEqual(acts(NOW, ["t1"], "runs"), []);
  assert.deepEqual(acts(NOW, ["t1"], "ok"), ["admit again", "tell", "delete branch"]);
  assert.deepEqual(acts(NOW, ["t1"], ["t1"]), ["delete branch"]);
  assert.deepEqual(acts(NOW, ["t1"]), ["rerun"]);
  assert.deepEqual(acts(NOW - 200 * MIN, ["t1"], "runs"), ["cancel"]);
  // An attempt before the failure is no first run of it.
  for (const before of ["skipped", "setup"] as const) assert.deepEqual([acts(NOW, before, ["t1"]), acts(NOW, before, ["t1"], ["t1"])], [["rerun"], ["delete branch"]]);
  // A rerun whose setup failed proves nothing: it runs once more, from the attempt it is at now.
  assert.deepEqual(acts(NOW, ["t1"], "setup"), ["rerun"]);
  assert.deepEqual(acts(NOW, ["t1"], "setup", "ok"), ["admit again", "tell", "delete branch"]);
  // Neither does one that was broken off, unless that happens again; and one that hung until it was cancelled is over.
  for (const off of ["cancelled", "skipped"] as const) assert.deepEqual([acts(NOW, ["t1"], off), acts(NOW, ["t1"], off, off), acts(NOW, ["t1"], off, "ok")], [["rerun"], ["delete branch"], ["admit again", "tell", "delete branch"]]);
  assert.deepEqual(acts(NOW - 200 * MIN, ["t1"], "cancelled"), ["delete branch"]);
  const refused = snapshot({ culprits: [entry(9, { state: "out", carId: null, out })], leftovers: ["old"], tips: [tip("old", check("test", ["t1"]))] });
  refused.waits = [tried(undefined, "rerun:old", NOW - 5 * MIN)];
  assert.deepEqual(step(refused).map((act) => act.do), ["rerun"]);
});

test("a build that breaks before the test matrix gets its legs: the named entry goes out at once, and nothing passes by the skipped matrix", () => {
  const [build, web] = ["win / build (w)", "web"];
  const matrix = "win / ${{ matrix.part == 'shard' && format('test {0}/{1}', matrix.shard, 2) || 'gate' }} (${{ matrix.os }})";
  const reading = (...checks: Check[][]) => {
    const s = oneCar(3, ["ok"]);
    s.train.expected = [build, web, "win / test 1/2 (w)", "win / test 2/2 (w)"].map((name) => ({ name, app: "ci", usualMs: 60 * MIN }));
    s.tips = [tip("car1", checks.flat())];
    s.verdicts = [{ sha: "car1", signature: `${build}\n(build)`, source: "model", cause: "entry", entries: [2], confidence: 0.9, reason: "It does not compile.", at: NOW }];
    s.waits = [tried(undefined, "rerun:car1", NOW - 40 * MIN)];
    const acts = decide(s, NOW);
    return { out: acts.flatMap((act) => (act.do === "out" ? [act.entry] : [])), replaced: acts.some((act) => act.do === "job" && act.job.kind === "build"), merged: acts.some((act) => act.do === "merge"), told: acts.some((act) => act.do === "tell" && act.row.key.startsWith("wait:")) };
  };
  const nothing = { out: [], replaced: false, merged: false, told: false };
  const gone = { out: [2], replaced: true, merged: false, told: false };
  assert.deepEqual(reading(check(build, "build"), check(web, "ok"), check(matrix, "skipped")), gone);
  assert.deepEqual(reading(check(build, "build", "runs"), check(web, "ok"), check(matrix, "skipped", "skipped").map((one) => ({ ...one, attempts: one.attempts.slice(0, 1) }))), gone, "also while the build runs again");
  assert.deepEqual(reading(check(build, "build"), check(web, "ok"), check("win / other ${{ matrix.os }}", "skipped")), nothing, "another matrix says nothing of these legs");
  const old = check(matrix, "skipped", "skipped").map((one) => ({ ...one, attempts: one.attempts.slice(0, 1) }));
  assert.deepEqual(reading(check(build, "build", "ok"), check(web, "ok"), old), nothing, "repaired: the legs are still to come");
  assert.deepEqual(reading(check(build, "build", "ok"), check(web, "build"), old), nothing, "also while another job is broken");
});

test("a job that hangs beside the failure is cancelled first, and the rerun has its whole time from its own start", () => {
  const out = { reason: "culprit", evidence: "", failure: { sha: "old", signature: "test\nt1", source: "model" } } as const;
  const hour = 60 * MIN;
  const run = (n: number, state: Attempt["state"], startedAt: number | null, endedAt: number | null): Attempt =>
    ({ n, state, startedAt, endedAt, failure: state === "failed" ? known({ stage: "tests", tests: ["t1"], complete: true }) : null });
  const failed = run(1, "failed", NOW - 6 * hour, NOW - 5 * hour);
  const old = (tests: Attempt[], other: Attempt, more: Partial<Snapshot> = {}) => {
    const s = snapshot({ culprits: [entry(9, { state: "out", carId: null, out })], leftovers: ["old"], ...more });
    s.tips = [tip("old", [{ name: "test", app: "ci", attempts: tests }, { name: "e2e", app: "ci", attempts: [other] }])];
    s.train.expected.push({ name: "e2e", app: "ci", usualMs: hour });
    return s;
  };
  const acts = (s: Snapshot) => step(s).map((act) => act.do);
  const hangs = run(1, "running", NOW - 6 * hour, null);
  assert.deepEqual(acts(old([failed], hangs)), ["cancel"]);
  const cancelled = run(1, "cancelled", NOW - 6 * hour, NOW - MIN);
  assert.deepEqual(acts(old([failed], cancelled)), ["rerun"]);
  assert.deepEqual(acts(old([failed, run(2, "queued", null, null)], cancelled)), []);
  assert.deepEqual(acts(old([failed, run(2, "running", NOW - 2 * hour, null)], cancelled)), []);
  assert.deepEqual(acts(old([failed, run(2, "success", NOW - 2 * hour, NOW)], cancelled)), ["admit again", "tell", "delete branch"]);
  assert.deepEqual(acts(old([failed], { ...cancelled, endedAt: NOW - 4 * hour })), ["delete branch"]);
  // The rerun of the other job is there first: it is left to go on, until it hangs in its turn.
  assert.deepEqual(acts(old([failed], run(2, "queued", null, null))), []);
  assert.deepEqual(acts(old([failed], run(2, "running", NOW - 4 * hour, null))), ["cancel"]);
  // While a car has the commit, the rerun names the job that hangs too, for that is what gets it cancelled.
  const live = old([failed], hangs, { entries: [entry(1)], cars: [car("1.1", [1], "old")], leftovers: [], culprits: [] });
  assert.deepEqual(pick(step(live), "rerun").flatMap((act) => act.checks.map((one) => one.name)), ["test", "e2e"]);
});

test("a check that only some cars run passes when its job is skipped, unless a job broke that it may stand behind", () => {
  const name = "windows / test 1/2";
  const lands = (checks: Check[], maySkip = true, want = name) => {
    const s = oneCar(1, []);
    s.train.expected.push({ name: want, app: "ci", usualMs: 60 * MIN, ...(maySkip ? { maySkip } : {}) });
    s.tips = [tip("car1", checks)];
    return landings(step(s)).length === 1;
  };
  const green = check("test", "ok");
  assert.deepEqual([lands([...green, ...check(name, "ok")]), lands([...green, ...check(name, ["t1"])]), lands(green)], [true, false, false]);
  assert.deepEqual([lands([...green, ...check("windows", "skipped")]), lands([...green, ...check("windows", "skipped")], false)], [true, false]);
  assert.deepEqual([lands([...green, ...check("web", "skipped")], true, "web"), lands([...green, ...check("web", "skipped")], false, "web")], [true, false]);
  assert.equal(lands([...green, ...check("windows", "skipped"), ...check("pick", "setup")]), false, "a job broke that is not on the list");
  assert.equal(lands([...green, ...check("windows", "skipped"), ...check("windows / build", "runs")]), false, "the workflow was called after all");
  // The rerun of the job before it has just passed: GitHub starts the skipped job in a moment.
  const pick_ = (...ago: number[]) => { const one = tip("", check("pick", "setup", "ok")); endedAgo(one, ...ago); return one.checks.is === "known" ? one.checks.value : []; };
  const old = (() => { const one = endedAgo(tip("", check("windows", "skipped")), 60); return one.checks.is === "known" ? one.checks.value : []; })();
  assert.deepEqual([lands([...green, ...old, ...pick_(61, 1)]), lands([...green, ...old, ...pick_(61, 30)]), lands([...green, ...old, ...pick_(40, 1)])], [false, true, true]);
});

test("a car that fails only as the default branch does lands when a job it does not need was skipped before anything broke", () => {
  /** A check whose attempts ended so many minutes ago. */
  const at = (name: string, runs: Run[], ...ago: number[]) => check(name, ...runs).map((one) => ({ ...one, attempts: one.attempts.map((attempt, i) => ({ ...attempt, startedAt: NOW - (ago[i]! + 9) * MIN, endedAt: NOW - ago[i]! * MIN })) }));
  const lands = (...checks: Check[][]) => {
    const s = oneCar(3, [], { tips: [probed(["t1"])] });
    s.train.expected.push({ name: "windows / test 1/2", app: "ci", usualMs: 60 * MIN, maySkip: true });
    s.tips = [tip("car1", checks.flat()), ...s.tips.slice(1)];
    return landings(step(s)).length === 1;
  };
  const red = at("test", [["t1"], ["t1"]], 40, 20), skipped = (ago: number) => at("windows", ["skipped"], ago);
  // The summary broke only because "test" did.
  assert.equal(lands(red, skipped(60), at("tested / CI passed", ["build", "build"], 39, 19)), true);
  assert.deepEqual([lands(red, skipped(40)), lands(red, skipped(30)), lands(red, skipped(20))], [false, false, false], "it may stand behind a run of the broken job");
  assert.equal(lands(red, skipped(60), at("pick", ["setup"], 60)), false, "another job broke when it was skipped");
  assert.equal(lands(red, skipped(60), at("pick", ["cancelled"], 55)), false, "the run may have been cancelled before the skip");
  assert.equal(lands(at("test", [["t1"], ["t1"]], 40, 0), skipped(60)), false, "the skip behind the last break may not be listed yet");
});

test("a check with paths is not needed by a car known to change none of them, unless it is there or no other check would be left", () => {
  const paths = ["book/**"], touches = [{ paths, head: "main0", any: false }];
  const lands = (o: { more?: Partial<Tip>; checks?: Check[]; only?: boolean } = {}) => {
    const s = oneCar(1, []);
    s.train.expected = [...(o.only ? [] : s.train.expected), { name: "book", app: "ci", usualMs: 60 * MIN, paths }];
    s.tips = [tip("car1", [...check("test", "ok"), ...(o.checks ?? [])], { touches, ...o.more })];
    return landings(step(s)).length === 1;
  };
  assert.equal(lands(), true);
  assert.equal(lands({ more: { touches: [{ ...touches[0]!, any: true }] } }), false);
  assert.equal(lands({ more: { touches: [{ ...touches[0]!, paths: ["docs/**"] }] } }), false, "it was read for other paths");
  assert.equal(lands({ more: { touches: undefined } }), false);
  for (const run of ["runs", "cancelled", "skipped", ["t1"]] as Run[]) assert.equal(lands({ checks: check("book", run) }), false, String(run));
  assert.equal(lands({ only: true }), false);
});

test("a car that lacks a check nothing can start is told of once and stays, and a car above that passes lands it", () => {
  const refused: Wait = unanswered(tried(undefined, "rerun:car1", NOW - 5 * MIN), { is: "refused", text: `${MISSING}"book" did not start` }, NOW - 5 * MIN);
  const opened = { pull: known({ number: 900, state: "open" as const, openedAt: NOW - 200 * MIN, lacked: known("nothing" as const) }) };
  const stuck = (...runs: Run[]) => {
    const s = oneCar(2, [], { waits: [{ ...refused, nextAt: NOW + MIN }] });
    s.train.expected.push({ name: "book", app: "ci", usualMs: 60 * MIN });
    s.tips = [tip("car1", check("test", ...runs), opened)];
    return s;
  };
  const s = stuck("ok"), acts = step(s);
  assert.deepEqual(acts.map((act) => act.do), ["tell"]);
  assert.match(pick(acts, "tell")[0]!.row.body, /"book" did not start/);
  assert.deepEqual(step(apply(s, acts)), []);
  s.entries.push(entry(3, { carId: "1.2" }));
  s.prs[3] = known(read(3));
  s.cars.push(car("1.2", [3], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
  s.tips.push(tip("car2", [...check("test", "ok"), ...check("book", "ok")]));
  assert.deepEqual(landings(step(s)), ["1.2"]);
  // The refusal is about the missing check only: one that failed once still has to fail again before anybody goes out for it.
  const red = stuck(["t1"]);
  red.tips.push(probed("ok"));
  red.waits[0]!.nextAt = NOW;
  const next = step(red);
  assert.deepEqual([outs(next), pick(next, "rerun").map((act) => act.checks.map(({ name }) => name))], [[], [["test", "book"]]]);
});

test("a run that was skipped says nothing about a failure", () => {
  const s = oneCar(1, ["setup", "setup", "setup"], { verdicts: [unsure("car1", "test\n(setup)")], tips: [probed("skipped")] });
  const acts = step(s);
  assert.deepEqual([outs(acts), pick(acts, "tell")], [[], []]);
});

test("a wrongly named PR comes back when the failure happens without it", () => {
  const out = { reason: "culprit", evidence: "", failure: { sha: "old", signature: "test\nt1", source: "model" } } as const;
  const culprits = [entry(9, { state: "out", carId: null, out })];
  const s = oneCar(4, [["t1"], ["t1"]], { culprits, verdicts: [unsure("car1")], tips: [probed("ok")] });
  assert.deepEqual(pick(step(s), "admit again").map((act) => [act.culprit, act.cleared]), [[9, ["test\nt1"]]]);
  const redMain = oneCar(2, ["runs"], { culprits, tips: [probed(["t1"])] });
  assert.deepEqual(pick(step(redMain), "admit again").map((act) => act.culprit), [9]);
  assert.deepEqual(pick(step(oneCar(2, [["t1"]], { culprits })), "admit again").map((act) => act.culprit), [9]);
  // So it does when the build of the default branch breaks by the same error.
  const brokenBuild = oneCar(2, ["runs"], { culprits, tips: [probed(["t1"])] });
  for (const { checks } of brokenBuild.tips) if (checks.is === "known") for (const { failure } of checks.value[0]!.attempts) if (failure?.is === "known") failure.value.stage = "build";
  assert.deepEqual(pick(step(brokenBuild), "admit again").map((act) => act.culprit), [9]);
  // Another PR breaks one of its two tests, or a car with the pin it needs fails: that says nothing about it.
  const [ninth] = structuredClone(culprits) as Entry[];
  const both = [{ ...ninth!, out: { ...out, failure: { ...out.failure, signature: "test\nt1\nt2" } } }];
  assert.deepEqual(pick(step(oneCar(2, [["t1"]], { culprits: both })), "admit again"), []);
  assert.deepEqual(pick(step(oneCar(2, [["t1", "t2"]], { culprits: both })), "admit again").length, 1);
  // The other of the two did not come back when every test ran again on its commit; in a run that stopped early it may hide.
  const again = (complete: boolean) => {
    const old = tip("old", check("test", ["t1", "t2"], ["t1", "t3"]));
    const { failure } = (old.checks.is === "known" && old.checks.value[0]!.attempts[1]) || {};
    if (failure?.is === "known") failure.value.complete = complete;
    return pick(step(oneCar(2, [["t1"]], { culprits: both, tips: [old] })), "admit again").length;
  };
  assert.deepEqual([again(true), again(false)], [1, 0]);
  // Its own commit ran again and passed; merged with commits of the default branch that it lacks, that is no word about it.
  const passed = (lacked: "nothing" | "content") => {
    const old = tip("old", check("test", ["t1"], "ok"));
    if (old.pull.is === "known" && old.pull.value) old.pull.value.lacked = known(lacked);
    return pick(step(oneCar(2, ["runs"], { culprits, tips: [old] })), "admit again").length;
  };
  assert.deepEqual([passed("nothing"), passed("content")], [1, 0]);
  // Runs of two workflows are listed one after the other: only a failure that ended after the pass speaks against it.
  const listed = (failedAgo: number) => {
    const old = tip("old", check("test", "ok", ["t1"]));
    if (old.checks.is === "known") old.checks.value[0]!.attempts[1]!.endedAt = NOW - failedAgo * MIN;
    return pick(step(oneCar(2, ["runs"], { culprits, tips: [old] })), "admit again").length;
  };
  assert.deepEqual([listed(1), listed(30)], [0, 1]);
  const pinned = { culprits: [{ ...ninth!, needsPin: "p" }], cars: [car("1.1", [1, 2], "car1", { pin: "p" })] };
  assert.deepEqual(pick(step(oneCar(2, [["t1"]], pinned)), "admit again"), []);
  // With the entry still in the car it is no proof.
  const inIt = { culprits, cars: [car("1.1", [1, 9], "car1")] };
  assert.deepEqual(pick(step(oneCar(1, [["t1"]], inIt)), "admit again"), []);
});

test("after a second loss the successor of the bottom car is two cars, and the cars above keep their members", () => {
  const s = oneCar(5, ["runs"]);
  s.train.losses = 1;
  s.entries.push(entry(6, { carId: "1.2" }));
  s.prs[6] = known(read(6));
  s.cars.push(car("1.2", [6], "car2", { parent: "1.1", on: "car1", base: commit("car1") }));
  s.tips.push(tip("car2", check("test", "runs")));
  s.prs[1] = known(read(1, { state: "closed" }));
  s.train.depth = 3;
  const { first, line } = untilAllRide(s);
  assert.deepEqual([line.map((one) => one.members), first.retire.map((one) => one.cause)], [[[2, 3], [4, 5], [6]], ["member out", "car below replaced"]]);
});

test("the lowest successor takes its place once it is built; the entries of the others wait, and the next car on it is formed from them", () => {
  const s = oneCar(3, ["runs"]);
  s.entries.push(entry(4, { carId: "1.2" }), entry(5, { carId: "1.2" }), entry(6, { carId: "1.3" }));
  for (const id of [4, 5, 6]) s.prs[id] = known(read(id));
  s.cars.push(car("1.2", [4, 5], "car2", { parent: "1.1", on: "car1", base: commit("car1") }), car("1.3", [6], "car3", { parent: "1.2", on: "car2", base: commit("car2") }));
  s.tips.push(tip("car2", check("test", "runs")), tip("car3", check("test", "runs")));
  s.prs[2] = known(read(2, { state: "closed" }));
  const builds = (acts: Action[]) => pick(acts, "job").flatMap(({ job }) => (job.kind === "build" ? [[job.input.on, job.input.entries]] : []));
  const lowest = finishJobs(apply(s, step(s)));
  const acts = step(lowest), [cars] = pick(acts, "cars");
  assert.deepEqual([cars?.retire.map((one) => one.car), cars && members(cars), cars?.waiting, cars?.losses], [["1.1", "1.2", "1.3"], [[1, 3]], [4, 5, 6], 1]);
  const [low] = cars?.insert ?? [], on = low?.tip.sha;
  assert.deepEqual(builds(acts), [[on, [4, 5]]]);
  // The build under way is waited for, and becomes the next car.
  const next = apply(lowest, acts);
  assert.deepEqual([builds(step(next)), pick(step(next), "cars")], [[], []]);
  assert.deepEqual(untilCars(finishJobs(next)).insert.map((one) => [one.parent, one.on, one.members]), [[low?.id, on, [4, 5]]]);
  // One of its entries goes out: the others do not wait for it to end.
  assert.deepEqual(builds(step({ ...next, prs: { ...next.prs, 5: known(read(5, { state: "closed" })) } })), [[on, [4, 6]]]);
  // A paused train forms no car, so there the line stays together.
  const paused = { ...lowest, train: { ...lowest.train, paused: true } };
  assert.deepEqual([pick(step(paused), "cars"), members(untilCars(paused))], [[], [[1, 3], [4, 5], [6]]]);
});

test("a conflict with the default branch or a rewind rebuilds the line on the head; an unknown answer does not", () => {
  const moved = (rooted: Answer<boolean>, conflict: Answer<boolean>) => {
    const s = oneCar(2, ["runs"], { rooted, head: known(commit("main1")) });
    s.tips = [tip("car1", check("test", "runs"), { conflict })];
    return s;
  };
  for (const s of [moved(known(false), known(false)), moved(known(true), known(true))]) {
    // The car below it has landed, and the head is not that car's tip.
    for (const one of s.cars) one.parent = "1.0";
    const cars = untilCars(s);
    const [built] = cars.insert;
    assert.deepEqual([cars.retire, built?.on, built?.parent, built?.members], [[{ car: "1.1", cause: "conflict" }], "main1", null, [1, 2]]);
  }
  assert.deepEqual(new Set(step(moved(unknown, unknown)).map((act) => act.do)), new Set(["wait"]));
});

test("a missing expected check never passes and takes nobody out; after its allowance it is started again", () => {
  const s = oneCar(2, ["missing"]);
  assert.deepEqual(step(s), []);
  s.tips = [tip("car1", [], { pull: known({ number: 900, state: "open", openedAt: NOW - 200 * MIN, lacked: known("nothing") }) })];
  assert.deepEqual(pick(step(s), "rerun").map((act) => act.checks), [[{ name: "test", attempt: 0 }]]);
  // While another job runs it may only be waiting for that one.
  s.tips = s.tips.map((one) => ({ ...one, checks: known(check("build", "runs")) }));
  assert.deepEqual(pick(step(s), "rerun"), []);
});

test("waiting entries form one car when approvals settle; the next head is merged in; a red car takes none on top", () => {
  const waiting = (id: number, more: Partial<Entry> = {}) => entry(id, { state: "waiting", carId: null, ...more });
  const s = snapshot({ entries: [waiting(2), waiting(1), waiting(3, { sha: "x" })] });
  s.prs[3] = unknown;
  assert.deepEqual(members(untilCars(s)), [[1, 2]]);
  const burst = snapshot({ entries: [waiting(1, { admittedAt: NOW - MIN })] });
  assert.deepEqual(step(burst), []);
  const onTop = (runs: Run[]) => {
    const under_ = oneCar(1, runs, { head: known(commit("main1")) });
    under_.tips = [tip("car1", check("test", ...runs), { behind: known("content") })];
    under_.entries.push(waiting(2));
    under_.prs[2] = known(read(2));
    return under_;
  };
  assert.deepEqual(untilCars(onTop(["runs"])).insert.map((one) => [one.parent, one.on, one.sync?.sha, one.members]), [["1.1", "car1", "main1", [2]]]);
  assert.deepEqual(pick(step(onTop([["t1"]])), "job").map(({ job }) => job.kind), ["diagnosis"]);
});

test("the next car takes the heaviest first, and of the versions of one PR the newest that can ride, in the place of the oldest", () => {
  const waiting = (id: number, more: Partial<Entry> = {}) => entry(id, { state: "waiting", carId: null, ...more });
  const line = [waiting(1), waiting(2), waiting(3), waiting(4), waiting(5, { pr: 103 })];
  const next = (weights: Snapshot["weights"], more: Partial<Snapshot> = {}) => {
    const s = snapshot({ entries: line, weights, ...more });
    s.train.carSize = 2;
    return members(untilCars(s));
  };
  assert.deepEqual([next({}), next({ 104: 10 }), next({ 101: 2, 103: 8 })], [[[1, 2]], [[4, 1]], [[5, 2]]]);
  assert.deepEqual(next({ 104: 10 }, { entries: line.map((one) => (one.id === 3 ? { ...one, rode: true } : one)) }), [[5, 4]], "it keeps the place of an older version that rode");
  const unread = Object.fromEntries([1, 2, 3, 4].map((id) => [id, known(read(id))]));
  assert.deepEqual(next({ 103: 8 }, { prs: unread }), [[3, 1]], "a newer version that cannot ride yet holds no older one back");
  const input = { on: "before", sync: null, entries: [5], probe: null, resolutions: [] };
  const result: Built = { tip: commit("before"), base: commit("before"), sync: null, pin: null, placed: [], contained: [], conflicts: [{ entry: 5, key: "k", personOnly: false }] };
  const jobs: Job[] = [{ key: jobKey({ kind: "build", input }), requestedAt: NOW - 60 * MIN, kind: "build", input, result }];
  assert.deepEqual(next({ 103: 8 }, { jobs }), [[3, 5]], "nor does one whose conflict on an earlier commit nobody resolved");
});

test("a build that ran while a newer version of one of its PRs was approved is used", () => {
  const waiting = (id: number, more: Partial<Entry> = {}) => entry(id, { state: "waiting", carId: null, ...more });
  let s = snapshot({ entries: [waiting(1), waiting(2)] });
  s = apply(s, step(s));
  s.entries.push(waiting(3, { pr: 101 }));
  s.prs[3] = known(read(3));
  assert.deepEqual(members(untilCars(finishJobs(s))), [[1, 2]]);
});

test("a weight that changes during a build loses no car: that build is used, and the car after it goes by the new weights", () => {
  let s = snapshot({ entries: [1, 2, 3, 4, 5, 6].map((id) => entry(id, { state: "waiting", carId: null })) });
  s.train.carSize = 2;
  for (const weights of [{}, { 106: 10 }, { 105: 9, 106: 1 }] as Snapshot["weights"][]) {
    s = { ...s, weights };
    s = apply(s, step(s));
  }
  assert.equal(s.jobs.length, 1);
  s = finishJobs(s);
  const first = untilCars(s);
  s = apply(s, [first]);
  s.tips = s.tips.map((one) => ({ ...tip(one.sha, check("test", "runs")), tree: one.tree }));
  assert.deepEqual([members(first), members(untilCars(s))], [[[1, 2]], [[5, 3]]]);
});

test("PRs whose car was replaced keep their place before heavier ones that never rode", () => {
  const s = oneCar(4, ["runs"]);
  s.train.carSize = 2;
  s.entries.push(entry(9, { state: "waiting", carId: null }));
  s.weights = { 109: 10 };
  s.prs = { ...s.prs, 1: known(read(1, { state: "closed" })), 9: known(read(9)) };
  // Only a full car fits on the commit it stood on; the fourth member waits again.
  assert.deepEqual(untilAllRide(s).line.map((one) => one.members), [[2, 3], [4, 9]]);
});

test("a build that never ends does not hold up new cars once one of its entries went out", () => {
  const waiting = (id: number) => entry(id, { state: "waiting", carId: null });
  const input = { on: "main0", sync: null, entries: [1, 2], probe: null, resolutions: [] };
  const jobs = [{ kind: "build", key: "old", requestedAt: NOW - 60 * MIN, input, result: null } as const];
  assert.deepEqual(step(snapshot({ entries: [waiting(1), waiting(2)], jobs })), []);
  const asked = pick(step(snapshot({ entries: [waiting(2)], jobs })), "job").flatMap(({ job }) => (job.kind === "build" ? [job.input.entries] : []));
  assert.deepEqual(asked, [[2]]);
});

test("in a repository that wants branches up to date, a green car lands behind commits that change no file, and gets a sync car behind others", () => {
  const s = oneCar(2, ["ok"], { head: known(commit("main1")) });
  s.train.strict = known(true);
  const synced = () => untilCars(s).insert.map((one) => [one.on, one.sync?.sha, one.members]);
  s.tips = [tip("car1", check("test", "ok"), { behind: known("content") })];
  assert.deepEqual(landings(step(s)), []);
  assert.deepEqual(synced(), [["car1", "main1", []]]);
  s.tips = [tip("car1", check("test", "ok"), { behind: known("commits") })];
  assert.deepEqual(landings(step(s)), ["1.1"]);
  const refused = (tries: number) => [{ what: "merge:1.1", firstAt: NOW, tries, nextAt: NOW + 60 * MIN, toldAt: null, last: { is: "refused" as const, text: "not up to date" } }];
  s.waits = refused(1);
  assert.deepEqual(step(s), []);
  s.waits = refused(2);
  assert.deepEqual(landings(step(s)), []);
  assert.deepEqual(synced(), [["car1", "main1", []]]);
});

test("the branch of a build stays until it is a car, and goes when it can no longer become one", () => {
  const waiting = snapshot({ entries: [entry(1, { state: "waiting", carId: null })] });
  const branches = (s: Snapshot): Snapshot => {
    const shas = s.jobs.flatMap((job) => (job.kind === "build" && job.result ? [job.result.tip.sha] : []));
    return { ...s, leftovers: shas, tips: [...s.tips, ...shas.map((sha) => tip(sha, [], { pull: known(null) }))] };
  };
  const built = branches(finishJobs(apply(waiting, step(waiting))));
  assert.deepEqual(step(built).map((act) => act.do), ["cars"]);
  const paused = structuredClone(built);
  paused.train.paused = true;
  assert.deepEqual(step(paused), []);
  assert.deepEqual(pick(step({ ...paused, head: unknown }), "delete branch"), []);
  paused.prs[1] = known(read(1, { state: "closed" }));
  assert.deepEqual(pick(step(paused), "delete branch").map((act) => act.sha), built.leftovers);
});

test("a PR that lands on its own CI has one try: what keeps it from landing then sends it to a car, and its own CI is left alone", () => {
  const pullIn = (state: "open" | "closed" | "merged") => known({ number: 101, state, openedAt: NOW - 60 * MIN, lacked: known("content" as const), theirs: true as const });
  const theirs = pullIn("open");
  const ran = (...runs: Run[]) => check("test", ...runs).map((one) => ({ ...one, app: "github-actions" }));
  const own = (more: Partial<Own> = {}): Own => ({
    head: "sha1", base: "main", turned: false, shared: false, checks: ran("ok"), pulled: ["test"], onto: "main0", tested: "main0", files: ["a"], since: [],
    tip: { ...commit("sha1"), pull: theirs, conflict: known(false), behind: known("content") }, from: commit("old0"), ...more,
  });
  const s = snapshot({ entries: [entry(1, { state: "waiting", carId: null }), entry(2, { state: "waiting", carId: null, admittedAt: NOW })], own: { 1: known(own()) } });
  s.train.expected = [{ name: "test", app: "github-actions", usualMs: 60 * MIN }];
  const acts = step(s), [made] = pick(acts, "cars");
  assert.deepEqual([made?.insert.map((one) => [one.members, one.tip.sha, one.state, one.on]), pick(acts, "merge").map(({ sha, pull, over }) => [sha, pull, over])], [[[[1], "sha1", "landing", "old0"]], [["sha1", 101, []]]]);
  // A conflict, a strict rule or a pause is asked of it as of a car.
  for (const more of [{ own: { 1: known(own({ tip: { ...own().tip, conflict: known(true) } })) } }, { train: { ...s.train, strict: known(true) } }, { train: { ...s.train, paused: true } }])
    assert.deepEqual(pick(step({ ...s, ...more }), "merge"), []);

  const landing = (more: { checks?: Check[]; pull?: Tip["pull"]; last?: Wait["last"]; due?: boolean; own?: Snapshot["own"]; there?: Tip["inDefault"]; hidden?: number }): Snapshot => {
    const now = apply(s, acts);
    const waits = now.waits.map((wait) => ({ ...wait, last: more.last ?? null, nextAt: more.due ? NOW : wait.nextAt }));
    if (more.hidden) waits.push({ ...tried(undefined, "pull:sha1", NOW - more.hidden * MIN), toldAt: NOW });
    return { ...now, own: more.own, tips: [tip("sha1", more.checks ?? ran("ok"), { pull: more.hidden ? unknown : more.pull ?? theirs, inDefault: more.there ?? known(false) })], waits };
  };
  const cases: [string, Parameters<typeof landing>[0], string[]][] = [
    ["the merge is under way", {}, []],
    ["GitHub refused it", { last: { is: "refused", text: "a review is missing" } }, ["cars"]],
    ["it has newer commits", { due: true, pull: pullIn("closed") }, ["cars"]],
    ["its CI ran again and failed", { due: true, checks: ran("ok", ["t1"]) }, ["cars"]],
    ["its CI hangs", { due: true, checks: ran("runs") }, ["cars"]],
    ["it may not land any more, and GitHub may still carry out the merge", { checks: ran("runs"), last: { is: "unknown", text: "502" } }, []],
    ["GitHub still shows it open, and the default branch has it", { due: true, checks: ran("runs"), there: known(true) }, ["landed"]],
    ["GitHub has not shown it for a while", { due: true, hidden: 10 }, []],
    ["GitHub has not shown it for long, and the default branch lacks it", { due: true, hidden: 40 }, ["cars"]],
    ["GitHub has not shown it for long, and the default branch has it", { due: true, hidden: 40, there: known(true) }, ["landed"]],
    ["GitHub has not shown it for long, and the default branch cannot be read", { due: true, hidden: 40, there: unknown }, []],
    ["GitHub did not answer, and nothing has changed", { due: true, own: { 1: known(own()) } }, ["merge"]],
    ["its CI was not read yet", { due: true }, []],
    ["the default branch changed its file meanwhile", { due: true, own: { 1: known(own({ since: ["a"] })) } }, ["cars"]],
    ["its CI cannot be read any more", { due: true, own: { 1: unknown } }, ["cars"]],
    ["it is merged", { pull: pullIn("merged") }, ["landed"]],
  ];
  for (const [name, more, expected] of cases) {
    const next = step(landing(more)).filter((act) => act.do !== "answered" && act.do !== "wait");
    assert.deepEqual(next.map((act) => act.do), expected, name);
    for (const act of pick(next, "cars")) assert.deepEqual([act.retire, act.insert, act.waiting, act.losses], [[{ car: "7.1", cause: "not landed" }], [], [1], 0], name);
  }
  const refused = landing(cases[1]![1]), after = apply(refused, step(refused));
  assert.deepEqual(pick(step({ ...after, own: { 1: known(own()) } }), "job").map(({ job }) => job.kind === "build" && job.input.entries), [[1, 2]], "it goes by car, with its place kept");
});

test("a run nobody needs is cancelled only when its failures are read", () => {
  const left = (...runs: Run[]) => step(snapshot({ leftovers: ["old"], tips: [tip("old", check("test", ...runs))] })).map((act) => act.do);
  assert.deepEqual([left("runs"), left("unread", "runs"), left(["t1"], "runs"), left(["t1"])], [["cancel"], ["wait"], ["cancel"], ["delete branch"]]);
});

test("a wait is tried ever more slowly, for ever, and a person hears of it once", () => {
  let wait = tried(undefined, "head", 0);
  const pauses = Array.from({ length: 30 }, () => {
    const from = wait.nextAt;
    wait = tried(wait, "head", from);
    return wait.nextAt - from;
  });
  assert.ok(pauses[0]! < pauses[2]! && pauses.every((pause) => pause <= 12 * MIN) && due(wait, wait.nextAt));
  const s = snapshot({ head: unknown, waits: [{ ...tried(undefined, "head", NOW - 40 * MIN), nextAt: NOW + MIN }] });
  assert.deepEqual(step(s).map((act) => act.do), ["tell"]);
});
