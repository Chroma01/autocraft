// A day of people: approvals, pushes, comments, holds, conflicts, merges by hand; and the admission, which is upstream of the train.
// Each pull request is made from the seed and its own number only, so the same one is the same whichever others are there.
import type { Entry } from "../../../src/train/types.ts";
import type { Sim } from "./act.ts";
import { HOUR, MIN, TEST_JOBS, type Defect, type Pr, type PrState } from "./world.ts";

export const FIRST_PR = 1000;
const APPROVER = { by: "lee", how: "merge command" };

export function pullRequest(sim: Sim, n: number, base: bigint, needsPin: string | null = null): Pr {
  const head = sim.world.commit(`pr-${n}`, base, true);
  const first: PrState = { at: 0, state: "open", draft: false, base: "main", head: head.sha, hold: false, changes: null, approval: null, gone: false };
  const pr: Pr = { n, log: [first], needsPin };
  sim.world.prs.set(n, pr);
  return pr;
}

/** `prs` by index, so that a smaller set keeps the times and the troubles of the ones that stay. */
export function load(sim: Sim, total: number, indexes: number[], inBurst?: number): void {
  const { world, faults, options } = sim;
  const { until } = options;
  const roll = (key: string) => faults.roll(key);
  const some = (name: string) => Math.floor(faults.rate(name) * (until / (24 * HOUR)) + roll(`how many ${name}`));
  const burst = roll("burst") < 0.4 ? { from: roll("burst from") * 0.4 * until, share: 5 / 6 } : { from: roll("burst from") * 0.8 * until, share: 0.15 };
  if (inBurst !== undefined) burst.share = inBurst / total;
  const defects: Defect[] = [];
  const breaks = (needs: bigint, key: string, build = false): Defect => {
    const check = build ? "build" : TEST_JOBS[Math.floor(roll(`where ${key}`) * TEST_JOBS.length)]!;
    const defect = { needs, fix: 0n, check, test: `breaks-${key.replaceAll(" ", "-")}.`, build };
    defects.push(defect);
    world.defects.push(defect);
    return defect;
  };
  const approve = (pr: Pr, at: number, sha: string) => world.change(pr, at, { approval: { sha, at, stands: "stands" }, changes: null });
  const at = (when: number, run: () => void) => { if (when < until) sim.at(when, run); };
  /** The author pushes what repairs the pull request, and it is approved again. */
  const repair = (pr: Pr, entry: Entry) => at(sim.now + HOUR + roll(`repair ${entry.id} ${pr.n}`) * 3 * HOUR, () => {
    const s = world.state(pr);
    if (s.state !== "open") return;
    let has = world.get(s.head).has | world.head().has;
    for (const c of world.clash(world.get(s.head).has, world.head().has)) has |= world.resolutionBit(c.key);
    const head = world.commit(`pr-${pr.n}-repair-${entry.id}`, has, true);
    for (const d of defects) if (sim.check.guilty(entry, d)) d.fix |= head.bit;
    world.change(pr, sim.now, { head: head.sha });
    approve(pr, sim.now + 1, head.sha);
  });

  const pin = Array.from({ length: some("pin") }, (_, i) => {
    const before = i ? world.get(`pin-${i - 1}`).has : world.head().has;
    const commit = world.commit(`pin-${i}`, before, true);
    world.pins.push(commit.sha);
    if (roll(`pin breaks ${i}`) < faults.rate("pinbreaks")) breaks(commit.bit, `pin ${i}`, roll(`pin where ${i}`) < 0.5);
    return { sha: commit.sha, from: Math.floor(roll(`pin from ${i}`) * total) };
  });

  const base = world.head().has;
  const approvedAt = (i: number) => {
    const r = (key: string) => roll(`pr ${FIRST_PR + i} ${key}`);
    return r("in burst") < burst.share ? burst.from + r("when") * 10 * MIN : r("when") * 0.92 * until;
  };
  const redAt = (i: number) => roll(`red main when ${i}`) * 0.7 * until;
  /** By index: the first pull request approved after the default branch turned red breaks the very same test, so its car may pass over it. */
  const same = new Map(Array.from({ length: some("redmain") }, (_, i) => i).filter((i) => roll(`same red ${i}`) < faults.rate("samered")).flatMap((i) => {
    const [first] = Array.from({ length: total }, (_, n) => n).filter((n) => approvedAt(n) > redAt(i)).toSorted((a, b) => approvedAt(a) - approvedAt(b));
    return first === undefined ? [] : [[first, i] as const];
  }));
  // The later approved needs the newer one.
  const repins = new Map<number, string>();
  for (const i of indexes.filter((one) => faults.hits("repins", `pr ${FIRST_PR + one} `)).toSorted((a, b) => approvedAt(a) - approvedAt(b))) {
    const commit = world.commit(`repin-${i}`, world.get(world.pins.at(-1) ?? "main-0").has, true);
    world.pins.push(commit.sha);
    repins.set(i, commit.sha);
  }
  for (const i of indexes) {
    const n = FIRST_PR + i;
    const r = (key: string) => roll(`pr ${n} ${key}`);
    const hits = (name: string, key = "") => faults.hits(name, `pr ${n} ${key}`);
    const approved = approvedAt(i);
    const pr = pullRequest(sim, n, base, repins.get(i) ?? pin.find((p) => i >= p.from && i < p.from + 3)?.sha ?? null);
    const head = world.get(`pr-${n}`);
    const partner = world.commits.get(`pr-${n - 1 - Math.floor(r("partner") * 20)}`);
    if (hits("culprit")) breaks(head.bit, `culprit ${n}`);
    const red = same.get(i);
    if (red !== undefined) breaks(head.bit, `outside red ${red}`, roll(`red main build ${red}`) < 0.3);
    if (hits("hidden")) { breaks(head.bit, `hidden ${n}`); if (partner) breaks(partner.bit, `hiding ${n}`, true); }
    if (hits("pair") && partner) breaks(head.bit | partner.bit, `pair ${n}`);
    if (hits("conflicts") && partner) clash(head.bit, partner.bit, `${n}`);
    at(approved, () => approve(pr, sim.now, world.state(pr).head));
    if (hits("pushes")) at(approved + r("push") * 4 * HOUR, () => {
      if (world.state(pr).state !== "open") return;
      const old = world.state(pr).head;
      const commit = world.commit(`pr-${n}-more`, world.get(old).has, true);
      world.change(pr, sim.now, { head: commit.sha });
      if (r("approve more") < 0.3) at(sim.now + r("approve when") * HOUR, () => { if (world.state(pr).state === "open") approve(pr, sim.now, commit.sha); });
    });
    for (let c = Math.floor(faults.rate("comments") + r("comments")); c > 0; c--) at(approved + (r(`comment ${c}`) * 6 - 1) * HOUR, () => world.change(pr, sim.now, {}));
    if (hits("exits")) exit(pr, approved + r("exit") * 4 * HOUR);
    if (hits("mergedbyhand")) at(approved + r("by hand") * 2 * HOUR, () => {
      const s = world.state(pr);
      if (s.state !== "open" || world.clash(world.head().has, world.get(s.head).has).length) return;
      const merged = world.outside(`by-hand-${n}`, sim.now, world.get(s.head).has, false);
      const broke = world.broken(merged.has).filter((d) => (d.needs & head.bit) !== 0n);
      if (broke.length) at(sim.now + (1 + r("mended") * 4) * HOUR, () => { const { bit } = world.outside(`mends-${n}`, sim.now); for (const d of broke) d.fix |= bit; });
    });
  }

  function clash(a: bigint, b: bigint, key: string): void {
    const kind = roll(`clash ${key}`);
    const resolution = world.resolutionBit(`clash-${key}`);
    world.clashes.push({ a, b, key: `clash-${key}`, resolvable: kind < 0.8, personOnly: kind > 0.95, resolution });
    if (kind < 0.8 && roll(`bad resolution ${key}`) < faults.rate("badresolution")) breaks(resolution, `resolution ${key}`);
  }
  /** One of the reasons that take a pull request out, and for most of them its end some time later. */
  function exit(pr: Pr, when: number): void {
    const back = when + 5 * MIN + roll(`back when ${pr.n}`) * 3 * HOUR;
    const changes: [Partial<PrState>, Partial<PrState> | null][] = [
      [{ hold: true }, { hold: false }], [{ draft: true }, { draft: false }], [{ state: "closed" }, { state: "open" }], [{ base: "release" }, { base: "main" }],
      [{ changes: when }, null], [{ gone: true }, null],
    ];
    const kind = Math.floor(roll(`exit kind ${pr.n}`) * (changes.length + 2));
    at(when, () => {
      const s = world.state(pr);
      if (s.state !== "open") return;
      if (kind === changes.length) world.change(pr, sim.now, { approval: s.approval && { ...s.approval, stands: "dismissed" } });
      else if (kind > changes.length) {
        // A force push that throws the approved commit away, and a new approval.
        const head = world.commit(`pr-${pr.n}-rewritten`, base, true);
        approve(pr, sim.now, world.change(pr, sim.now, { head: head.sha }) ?? head.sha);
      } else world.change(pr, sim.now, changes[kind]![0]);
    });
    if (roll(`back ${pr.n}`) < 0.7) at(back, () => {
      const s = world.state(pr);
      if (s.state === "merged" || kind > changes.length) return;
      const undo = changes[kind]?.[1];
      if (undo) world.change(pr, sim.now, undo);
      else if (!s.gone) approve(pr, sim.now, s.head);
    });
  }

  // The default branch.

  for (let i = 0; i < some("outside"); i++) at(roll(`outside ${i}`) * until, () => {
    const commit = world.outside(`outside-${i}`, sim.now);
    const victim = world.commits.get(`pr-${FIRST_PR + Math.floor(roll(`outside victim ${i}`) * total)}`);
    if (faults.rate("conflicts") && roll(`outside clash ${i}`) < 0.3 && victim && !world.contains(commit, victim.sha)) clash(commit.bit, victim.bit, `outside-${i}`);
  });
  for (let i = 0; i < some("redmain"); i++) at(redAt(i), () => {
    const commit = world.outside(`outside-red-${i}`, sim.now);
    const defect = breaks(commit.bit, `outside red ${i}`, roll(`red main build ${i}`) < 0.3);
    at(sim.now + (1 + roll(`red main fixed ${i}`) * 5) * HOUR, () => { defect.fix |= world.outside(`outside-fix-${i}`, sim.now).bit; });
  });
  if (roll("rewind") < faults.rate("rewind")) at(roll("rewind when") * 0.9 * until, () => {
    const before = world.head();
    const commit = world.outside("outside-mistake", sim.now);
    // The force push takes back that commit and nothing else.
    at(sim.now + (2 + roll("rewind after") * 40) * MIN, () => { if (world.head() === commit) world.moveMain(before, sim.now); });
  });

  // Somebody changes the setting of how many cars run at once.
  for (let i = 0; i < some("depth"); i++) at(roll(`depth ${i}`) * until, () => { sim.train = { ...sim.train, version: sim.train.version + 1, depth: 3 - sim.train.depth }; });

  admission(sim, repair);
}

/** Admission: a look at every approval each minute. `repair` hears of each entry that needs its author. */
export function admission(sim: Sim, repair: (pr: Pr, entry: Entry) => void = () => {}): void {
  const { world, faults } = sim;
  const repaired = new Set<number>();
  const admit = () => {
    for (const pr of world.prs.values()) {
      const s = world.state(pr);
      if (!s.approval || s.state !== "open") continue;
      const before = sim.entries.get(sim.newest.get(pr.n) ?? 0);
      const same = before?.sha === s.approval.sha;
      if (same && (sim.live.has(before.id) || before.state === "landed")) continue;
      if (same && before.approval.at === s.approval.at && ["conflict", "culprit", "superseded"].includes(before.out!.reason)) continue;
      const approval = { ...APPROVER, at: s.approval.at };
      if (world.reasons(s, { sha: s.approval.sha, approval }).length || world.contains(world.head(), s.approval.sha)) continue;
      sim.admit({ pr: pr.n, sha: s.approval.sha, approval, needsPin: pr.needsPin });
    }
    for (const e of sim.entries.values()) {
      const why = e.out?.reason;
      if ((why !== "culprit" && why !== "conflict") || repaired.has(e.id)) continue;
      repaired.add(e.id);
      // The author of a pull request that was named wrongly has nothing to repair.
      if (!sim.check.wronged.some(({ id }) => id === e.id) && faults.roll(`repairs ${e.pr}`) < 0.7) repair(world.prs.get(e.pr)!, e);
    }
  };
  const every = () => { admit(); sim.at(sim.now + MIN, every); };
  sim.at(10_000, every);
}
