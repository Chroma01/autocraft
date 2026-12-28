// The new merge train in the simulated world: the walk-throughs of its design with their times as bounds, days with every fault, and a proof
// that the checks see a broken train. More seeds: scripts/trainsim.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/train/decide.ts";
import type { Action, Snapshot, Verdict } from "../src/train/types.ts";
import { Sim, type Decide } from "./sim/newtrain/act.ts";
import { pick } from "./sim/newtrain/faults.ts";
import { admission, pullRequest } from "./sim/newtrain/load.ts";
import { run } from "./sim/newtrain/run.ts";
import { HOUR, MIN, type World } from "./sim/newtrain/world.ts";

/** The longest run: two waits for a machine, the build and the longest test. */
const WAIT = 25 * MIN;
const T = 2 * WAIT + 62 * 1.15 * MIN;

type Scene = { sim: Sim; world: World; landed: () => number; out: () => string[]; until: (hours: number) => void };

/** `prs` approved within `within`, from the minute 0 on; number 1 is the first. */
function scene(prs: number, options: { within?: number; model?: (right: Verdict) => Verdict | null; pins?: Record<number, string>; decide?: Decide; ownCi?: boolean } = {}): Scene {
  const sim = new Sim({ seed: "scene", faults: [], scale: 1, decide: options.decide ?? decide, until: 0, world: { waitMs: WAIT, machines: 24, strict: false, ownCi: options.ownCi }, model: options.model });
  const { world } = sim;
  world.reaches = () => true;
  world.pins.push(world.commit("pin-b", world.head().has, true).sha);
  for (let n = 1; n <= prs; n++) {
    const pr = pullRequest(sim, n, world.head().has, options.pins?.[n] ?? null);
    sim.at((n / prs) * (options.within ?? MIN), () => world.change(pr, sim.now, { approval: { sha: `pr-${n}`, at: sim.now, stands: "stands" } }));
  }
  admission(sim);
  return {
    sim, world, landed: () => [...sim.entries.values()].filter((e) => e.state === "landed").length,
    out: () => [...sim.entries.values()].filter((e) => e.state === "out").map((e) => `${e.pr} ${e.out?.reason}`).toSorted(),
    until: (hours) => { sim.run(hours * HOUR); assert.deepEqual(sim.check.broken, []); },
  };
}
const breaks = (world: World, commit: string, name: string, check = "test-2") =>
  world.defects.push({ needs: world.get(commit).bit, fix: 0n, check, test: `${name}.`, build: check === "build" });
const notices = (sim: Sim, prefix: string) => [...sim.outbox.keys()].filter((key) => key.startsWith(prefix));

test("7.1 one culprit among 242 costs the others one run", () => {
  const s = scene(242);
  breaks(s.world, "pr-100", "one");
  s.until((2 * T + 30 * MIN) / HOUR);
  assert.equal(s.landed(), 241);
  assert.deepEqual(s.out(), ["100 culprit"]);
});

test("7.1 without any answer of the model half of the car lands after two more runs, and the culprit is found", () => {
  const s = scene(242, { model: () => null });
  breaks(s.world, "pr-200", "one");
  s.until((3.5 * T + HOUR) / HOUR);
  assert.ok(s.landed() >= 121, `${s.landed()} landed`);
  s.until(((3 + Math.log2(242)) * T) / HOUR);
  assert.equal(s.landed(), 241);
});

test("7.1 with a pin commit in both halves of each split car the search is no longer than without", () => {
  const search = (pins: Record<number, string>) => {
    const s = scene(16, { model: () => null, pins });
    breaks(s.world, "pr-14", "one");
    s.until(8 * T / HOUR);
    assert.deepEqual([s.landed(), s.out()], [15, ["14 culprit"]]);
    return s.sim.world.stats.runs;
  };
  assert.ok(search({ 1: "pin-b", 16: "pin-b" }) <= search({}));
});

test("7.2 three culprits in a car of 300, one of them unnamed", () => {
  const s = scene(300, { model: (right) => (right.signature.includes("three") ? { ...right, confidence: 0.6 } : right) });
  breaks(s.world, "pr-20", "one");
  breaks(s.world, "pr-120", "two", "test-1");
  breaks(s.world, "pr-220", "three", "test-3");
  s.until(2 * (T / HOUR) + 1);
  assert.deepEqual(s.out(), ["120 culprit", "20 culprit"]);
  s.until(((3 + Math.log2(300)) * T) / HOUR);
  assert.equal(s.landed(), 297);
});

test("7.3 a package mirror that is down for an hour costs no car and no PR", () => {
  const s = scene(80);
  s.world.infra = (_sha, _job, _n, start) => (start > 20 * MIN && start < 80 * MIN ? { kind: "setup" } : null);
  s.until((2 * T + HOUR) / HOUR);
  assert.equal(s.landed(), 80);
  assert.deepEqual([...s.sim.cars.values()].filter((c) => c.kind === "train").map((c) => c.state), ["landed"]);
});

test("7.4 a hand merge turns the default branch red: the cars land on, nobody goes out, a person hears of it once", () => {
  const s = scene(40);
  s.sim.at(15 * MIN, () => breaks(s.world, s.world.outside("by-hand", s.sim.now).sha, "red"));
  for (let n = 101; n <= 110; n++) {
    const pr = pullRequest(s.sim, n, s.world.head().has);
    s.sim.at(1.5 * HOUR, () => s.world.change(pr, s.sim.now, { approval: { sha: `pr-${n}`, at: s.sim.now, stands: "stands" } }));
  }
  s.until((T + 30 * MIN) / HOUR);
  assert.equal(s.landed(), 40);
  s.until((1.5 * HOUR + 3 * T + HOUR) / HOUR);
  assert.equal(s.landed(), 50);
  assert.deepEqual(s.out(), []);
  assert.equal(notices(s.sim, "outside:").length, 1);
});

test("7.5 a pod that dies at any boundary of a landing loses nothing but a few minutes", () => {
  let boundary = 0;
  let killAt = -1;
  const landing: number[] = [];
  const play = () => {
    boundary = 0;
    const s = scene(10);
    s.sim.faults.hits = (name) => name === "kill" && ++boundary === killAt;
    s.sim.at(T / 2, () => { const { log } = s.sim; s.sim.log = (line) => { if (killAt < 0 && line().includes('"landing"')) landing.push(boundary); log.call(s.sim, line); }; });
    s.until((T + 30 * MIN) / HOUR);
    assert.equal(s.landed(), 10, `killed at boundary ${killAt}`);
    assert.equal(s.world.main.length, 2);
  };
  play();
  assert.equal(landing.length, 1);
  for (let k = landing[0]! - 4; k < landing[0]! + 8; k++) { killAt = k; play(); }
});

test("7.6 500 approvals in ten minutes, five culprits and a hold", () => {
  const s = scene(500, { within: 10 * MIN });
  for (const [i, n] of [40, 130, 220, 310, 400].entries()) breaks(s.world, `pr-${n}`, `bad-${i}`, `test-${1 + (i % 3)}`);
  s.sim.at(50 * MIN, () => s.world.change(s.world.prs.get(77)!, s.sim.now, { hold: true }));
  s.until(6.75);
  assert.equal(s.landed(), 494);
  assert.equal(s.out().length, 6);
});

test("7.7 a pin that breaks the app takes out the PRs that need it, and the others land on the old pin", () => {
  const s = scene(80, { pins: { 10: "pin-b", 11: "pin-b", 50: "pin-b" } });
  breaks(s.world, "pin-b", "pin", "build");
  s.until((2 * T + 30 * MIN) / HOUR);
  assert.equal(s.landed(), 77);
  assert.deepEqual(s.out(), ["10 culprit", "11 culprit", "50 culprit"]);
});

/** Two PRs that pass alone and break each other in a file that both change, approved 5 min apart: each was tested without the other. */
const pair = (change: Decide = decide) => {
  const s = scene(2, { within: 10 * MIN, ownCi: true, decide: change });
  s.world.defects.push({ needs: s.world.get("pr-1").bit | s.world.get("pr-2").bit, fix: 0n, check: "test-1", test: "both.", build: false });
  return s;
};
const alone = (s: Scene) => [...s.sim.cars.values()].filter((c) => c.kind === "train" && c.tip.sha.startsWith("pr-")).map((c) => c.tip.sha);

test("of two PRs that change one file the first lands on its own CI, and the second needs a car, which shows that they break each other", () => {
  const s = pair();
  s.until(4 * T / HOUR);
  assert.deepEqual([alone(s), s.out(), s.world.broken(s.world.head().has)], [["pr-1"], ["2 culprit"], []]);
});

test("the checks see a train that lands a PR over a change of its file", () => {
  const { sim } = pair((s, now) => decide({ ...s, ...(s.own && { own: Object.fromEntries(Object.entries(s.own).map(([id, own]) => [id, own.is === "known" ? { ...own, value: { ...own.value, since: [] } } : own])) }) }, now));
  sim.run(HOUR);
  assert.deepEqual(sim.check.broken.map(({ rule }) => rule), ["16 shared file"]);
});

test("while an approval comes every minute, one that needs a car is in a car within 12 min, and the others land on their own CI until then", () => {
  const s = scene(30, { within: 30 * MIN, ownCi: true });
  breaks(s.world, "pr-5", "red");
  s.until(0.1);
  assert.deepEqual(alone(s), ["pr-1", "pr-2", "pr-3", "pr-4"]);
  s.until((5 + 12) / 60);
  const entry = [...s.sim.entries.values()].find(({ pr }) => pr === 5)!;
  assert.equal(entry.state, "riding");
  assert.ok(alone(s).length >= 10, alone(s).join());
  s.until(4 * T / HOUR);
  assert.deepEqual([s.landed(), s.out()], [29, ["5 culprit"]]);
});

test("days with every fault, on which PRs may land on their own CI", () => {
  let landed = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const day = run({ seed, prs: 40, burst: 0, ownCi: true, faults: pick("all"), scale: 1 });
    assert.deepEqual(day.broken, [], `seed ${seed}`);
    landed += day.alone;
  }
  assert.ok(landed >= 12, `${landed} landed without a car`);
});

for (let seed = 1; seed <= 20; seed++)
  test(`a day with every fault, seed ${seed}`, () => assert.deepEqual(run({ seed, prs: 60, faults: pick("all"), scale: 1 }).broken, []));

const live = (s: Snapshot) => s.cars.filter((c) => c.kind === "train");
const sabotage: Record<string, { rule: string; change: (s: Snapshot, acts: Action[]) => Action[] }> = {
  "lands a car that is not green": { rule: "3 green", change: (s, acts) => {
    const car = live(s)[0];
    const pull = car && s.tips.find((t) => t.sha === car.tip.sha)?.pull;
    if (!car || pull?.is !== "known" || !pull.value) return acts;
    return [{ do: "merge", car: car.id, pull: pull.value.number, sha: car.tip.sha, over: [], onto: null, wait: "sabotage", why: "" }];
  } },
  "drops a PR on an unknown answer": { rule: "false exit", change: (s, acts) => {
    const entry = s.entries.find((e) => s.prs[e.id]?.is === "unknown" && e.state !== "out" && e.state !== "landed");
    return entry ? [{ do: "out", entry: entry.id, exit: { reason: "closed", evidence: "no answer", failure: null }, why: "" }] : acts;
  } },
  "edits a car": { rule: "5 edited", change: (s, acts) => {
    const car = live(s).find((c) => c.members.length > 1);
    return car ? [{ do: "cars", retire: [], insert: [{ ...car, members: car.members.slice(1) }], waiting: car.members.slice(0, 1), losses: 0, why: "" }] : acts;
  } },
};
for (const [name, { rule, change }] of Object.entries(sabotage))
  test(`the checks see a train that ${name}`, () => {
    const { broken } = run({ seed: 1, prs: 60, faults: pick("noanswer"), scale: 10, hours: 6, decide: (s, now) => change(s, decide(s, now)) });
    assert.ok(broken.some((b) => b.rule === rule), JSON.stringify(broken.map((b) => b.rule)));
  });
