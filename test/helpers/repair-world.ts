// The simulated world (test/sim) with the repair job (src/repair) beside the core's steps: the real reducer, tasks, gate, effects and merge
// train, over a repair batch's GitHub that lives in the simulator's commit graph.
import assert from "node:assert/strict";
import { InfraError } from "../../src/effects/infra.ts";
import { liveBatches } from "../../src/data/repair/index.ts";
import { loadItemRow } from "../../src/data/item/index.ts";
import { emitLater } from "../../src/item/events.ts";
import { loadFactsMany } from "../../src/item/facts.ts";
import { itemId, type FailingTest, type ItemKey, type ItemRow, type LinkFacts } from "../../src/item/contract.ts";
import type { RepairGithub } from "../../src/repair/github.ts";
import { repairStep } from "../../src/repair/run.ts";
import type { Db } from "../../src/db/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import { coreSimDeps } from "../core-sim.ts";
import { realSteps, runScenario } from "../sim/run.ts";
import type { SimEnd, SimWorld } from "../sim/contract.ts";
import type { SimReportFull } from "../sim/check.ts";
import { addCommit, holdsOf, pairKey, send, SIM_APP, SIM_CHECK, SIM_MENTION, sha, simWorld, type Sim } from "../sim/world.ts";
import { testDatabase } from "../test-db.ts";

const MIN = 60_000;
/** What a job that dies in the middle throws (InfraError), as `dieAfter` does. */
export const DIED = "the job died here";
export const WHO = "mira";
const START = "2026-12-01T08:00:00.000Z";
export const failed = { outcome: "failed" as const, summary: "The test needs another design." };
export const failure: FailingTest = { id: "test lib::ruler", check: SIM_CHECK };
/** Where the checks of a red pull request say their failure is, as a read of their logs gives it (the simulator has no logs). */
const FAILS_AT: FailingTest = { ...failure, location: "src/lib.rs:3" };

/** One pull request of a repair batch as it was opened. */
export type Opened = { number: number; members: number[]; body: string };
export type RepairWorld = {
  world: Sim; db: Db; opened: Opened[];
  /** Commits of the default branch in each opened batch branch's tip, the member heads it merged, by branch. */
  branches: Map<string, string>;
  /** The branches AutoCraft deleted of batches that ended before their pull request was approved. */
  deleted: string[];
  row(n: number): Promise<ItemRow>;
  /** The open question's text of #n, or null. */
  question(n: number): Promise<string | null>;
};
export type Plan = {
  prs: number;
  /** Before the command: scripts, conflicts, what kept the pull requests from merging. */
  before?: (w: RepairWorld, prs: ItemKey[]) => Promise<void>;
  /** The titles of pull requests, by number (the simulator's by default). */
  titles?: Record<number, string>;
  /** The numbers sent; all by default. */
  sent?: number[];
  /** When batch PR `members` opens: its CI, as red with these ends of its CI fixes; null: green. */
  ci?: (members: number[]) => SimEnd[] | null;
  /** The members a failure points at. */
  blame?: (members: number[]) => Map<number, string>;
  /** The files a member's own commits change. */
  changes?: (n: number) => string[];
  /** The members a writer's changes-requested review stands on, as the facts say it. */
  reviewed?: Set<number>;
  /** The links of members, as the facts say them, by number; read at each load, so a test may add one later. */
  links?: Map<number, Partial<LinkFacts>>;
  /** What people do after the command, at minutes from it. */
  then?: { at: number; act: (w: RepairWorld) => Promise<void> }[];
  /** The members that conflict with the default branch itself: their conflict is resolved for the batch even when no other member is merged. */
  baseConflicts?: number[];
  /** Deleting a batch's branch fails once with a passing GitHub trouble. */
  dropFailsOnce?: true;
  /** GitHub refuses to close the batch's pull request, for good. */
  closeRefused?: true;
  /** Right after the first push of a batch's branch, before the batch has stored it. */
  afterPush?: (w: RepairWorld) => Promise<void>;
  /** The write (GitHub's or an event's), counted from 1, after which the job dies once. */
  dieAfter?: number;
  /** How long the world runs after the last act. */
  settle?: number;
};

export const at = (n: number): ItemKey => ({ repo: "app", number: n });

export async function repairWorld(plan: Plan, check: (w: RepairWorld, r: SimReportFull, writes: number) => Promise<void>): Promise<void> {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await t.open({ app: true });
    const world = simWorld(db, START);
    await coreSimDeps(world, { train: true, forkWorkflows: true });
    const { state, github: gh } = world;
    const opened: Opened[] = [], branches = new Map<string, string>(), deleted: string[] = [];
    const q = queryDb(db);
    const w: RepairWorld = {
      world, db, opened, branches, deleted,
      row: async (n) => (await loadItemRow(db, at(n)))!,
      question: async (n) => (await q.get(q.k.selectFrom("main.questions").select("text").where("repo", "=", "app").where("number", "=", n).where("state", "=", "open")))?.text ?? null,
    };
    let writes = 0, pushed = 0, dropTried = 0;
    /** Counts a write that is done, and dies after the one the plan names. */
    const done = (): void => { if (++writes === plan.dieAfter) throw new InfraError("github", DIED); };
    const conflicts = (tip: string, n: number): boolean => [...holdsOf(state, tip)].some((id) => state.textual.has(pairKey(id, itemId(at(n)))));
    const merged = (tip: string, m: { number: number; head: string }): string => {
      const c = sha({ ...state, seq: 0 } as typeof state, `${tip}+${m.head}`);
      addCommit(state, c, [tip, m.head], []);
      return c;
    };
    const membersOf = (tip: string): number[] => [...holdsOf(state, tip)].filter((id) => state.items.get(id)?.state === "open").map((id) => Number(id.split("#")[1])).sort((a, b) => a - b);
    const github: RepairGithub = {
      liveHeads: async (_db, _repo, ns) => new Map(ns.flatMap((n): [number, string][] => { const it = gh.item(at(n)); return it.state === "open" && !it.draft ? [[n, it.head!]] : []; })),
      authorChanges: async (_db, _repo, _base, m) => plan.changes?.(m.number) ?? ["src/lib.rs"],
      openOn: async (_db, _item, branch) => [...state.items.values()].filter((x) => x.branch === branch && x.state === "open").map((x) => ({ pr: { number: x.key.number, url: "" }, head: x.head! })),
      mirror: async () => true,
      mainHead: async () => state.repos.get("app")!.mainHead,
      merge: async (_db, _repo, tip, m) => (conflicts(tip, m.number) || (tip === state.repos.get("app")!.mainHead && plan.baseConflicts?.includes(m.number)) ? null : merged(tip, m)),
      mergeResolved: async (_db, _repo, { tip, member, resolution: r }) => (r.commit && state.resolutions.has(r.commit) && r.base === tip ? merged(tip, member) : null),
      push: async (_db, o) => {
        const branch = `autocraft/repair-${o.id}`, was = branches.get(branch) ?? null;
        if (was === o.sha || (o.moveOnly && was === null)) return;
        if (o.expect !== "first" && was !== o.expect) throw new Error(`the lease on ${branch} failed`);
        branches.set(branch, o.sha);
        if (!pushed++) await plan.afterPush?.(w);
        done();
      },
      open: async (db, o) => {
        await github.push(db, { item: o.item, id: o.id, sha: o.sha, expect: "first" });
        const branch = `autocraft/repair-${o.id}`, head = branches.get(branch)!;
        const was = [...state.items.values()].find((x) => x.branch === branch && x.state === "open");
        if (was) return { number: was.key.number, url: "" };
        const members = membersOf(head);
        const pr = await gh.openPr({ repo: "app", author: SIM_APP, branch, head, title: o.title, body: o.body } as Parameters<typeof gh.openPr>[0]);
        opened.push({ number: pr.number, members, body: o.body });
        const ends = plan.ci?.(members) ?? null;
        if (ends) {
          await gh.checks(pr, { state: "red", failing: [failure] });
          world.runners.script(pr, "ci-fix", ends);
        }
        done();
        return { number: pr.number, url: "" };
      },
      closeOwn: async (_db, pr) => { if (plan.closeRefused) throw new Error("HTTP 403: Resource not accessible by integration"); if (gh.item(pr).state === "open") { await gh.close(pr, SIM_APP); done(); } },
      dropBranch: async (_db, _repo, id) => { if (plan.dropFailsOnce && !dropTried++) throw new InfraError("github", "GitHub is not answering"); deleted.push(`autocraft/repair-${id}`); branches.delete(`autocraft/repair-${id}`); done(); },
      blame: async (_db, _repo, o) => plan.blame?.(o.members.map((m) => m.number)) ?? new Map(),
    };
    const facts = async (on: Db, items: ItemKey[], now: string) => {
      const all = await loadFactsMany(on, items, now);
      for (const f of all.values()) {
        if (f.kind === "pr" && plan.reviewed?.has(f.item.number)) f.merge.changesRequested = { by: ["rev"] };
        const links = plan.links?.get(f.item.number);
        if (f.kind === "pr" && links) f.links = { ...f.links, ...links } as LinkFacts;
        if (f.kind === "pr" && f.ci.state === "red") f.ci.tests = [FAILS_AT];
      }
      return all;
    };
    const steps = {
      ...realSteps,
      effects: async (...a: Parameters<typeof realSteps.effects>) => {
        const r = await realSteps.effects(...a);
        const mine = await repairStep(db, a[1], { github, send: async (on, at, events) => { await emitLater(on, at, events); if (events.length) done(); }, facts })
          .catch((e: unknown) => { if (e instanceof Error && e.message.includes(DIED)) return { did: 1 }; throw e; });
        return { did: r.did + mine.did };
      },
    };
    const prs: ItemKey[] = [];
    const sent = plan.sent ?? Array.from({ length: plan.prs }, (_, i) => i + 1);
    const start = 2 * 60;
    const r = await runScenario(world, {
      name: "repair", repos: ["app"], maintainers: [WHO], settleMs: (plan.settle ?? 150) * MIN,
      steps: [
        { atMs: 0, act: async (s: SimWorld) => {
          await s.runners.connect(WHO, { slots: 6 });
          for (let i = 0; i < plan.prs; i++) prs.push(await s.github.openPr({ repo: "app", author: "contributor", fork: true, ...(plan.titles?.[i + 1] ? { title: plan.titles[i + 1]! } : {}) }));
          await plan.before?.(w, prs);
        } },
        { atMs: start * MIN, act: async () => { await gh.comment(prs[sent[0]! - 1]!, WHO, `${SIM_MENTION} batch and fix${sent.length > 1 ? `: ${sent.map((n) => `#${n}`).join(", ")}` : ""}`); } },
        ...(plan.then ?? []).map((x) => ({ atMs: (start + x.at) * MIN, act: () => x.act(w) })),
      ],
    }, steps);
    await check(w, r, writes);
  } finally {
    await t.close();
  }
}

/** #n's CI is red, and both CI fixes AutoCraft made on it failed: it asks. */
export async function stuck(w: RepairWorld, pr: ItemKey): Promise<void> {
  w.world.runners.script(pr, "ci-fix", [failed, failed]);
  // After the merge command approved the fork's runs, which start its CI.
  w.world.clock.at(w.world.clock.ms() + 5 * MIN, () => w.world.github.checks(pr, { state: "red", failing: [failure] }));
  await w.world.github.comment(pr, WHO, `${SIM_MENTION} merge`);
}

/** The batches still live. */
export const live = async (w: RepairWorld): Promise<number> => (await liveBatches(w.db)).length;

export const stateOf = (r: SimReportFull, n: number): string => r.items.find((i) => i.item.number === n)!.state;
export const told = (r: SimReportFull): string => `\n${r.items.map((i) => `${itemId(i.item)} ${i.state}: ${i.line}`).join("\n")}`;
/** The pull requests AutoCraft pushed `kind`'s work to. */
export const pushes = (r: SimReportFull, kind: string): (number | undefined)[] => r.writes.filter((x) => x.kind === "push" && x.detail === kind).map((x) => x.item?.number);
/** No invariant of the core broke, and nothing was pushed or merged without its approval. */
export function sound(r: SimReportFull): void {
  assert.deepEqual(r.violations, [], told(r));
  assert.deepEqual(r.outsideI8, [], told(r));
  assert.deepEqual(r.train, [], told(r));
}
