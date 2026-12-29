// One step of the merge train: read the rows, read the world, decide, write the intents, act, write the results. A step holds nothing
// that a later one needs, so it may die anywhere. It runs under the repo's merge lane (src/data/merge/lanes.ts), which only saves work:
// what makes two steps safe is the version each write names.
import type { Db } from "../db/index.ts";
import { admit, cleared, MERGE_OFF, deliver, load, loadLineFacts, sharedHeads, store, type Loaded } from "../data/train/index.ts";
import { wakeMergeLane } from "../data/merge/index.ts";
import { recalledRequired } from "../merge/required-checks.ts";
import { notAsked } from "./car-check-rules.ts";
import { readWaitsEnd } from "./car-read-verdicts.ts";
import { decide, watchedOuts } from "./decide.ts";
import { landingBar } from "./eligible.ts";
import { heldNotes } from "./landing.ts";
import { withRequired, type Expected } from "./expected.ts";
import { isDirect, type Outside, type Result, type Rows } from "./io.ts";
import { asksOwn, OWN_READ, tipOfOwn } from "./own.ts";
import type { Parts } from "./parts.ts";
import { toldOf } from "./told.ts";
import type { Action, Answer, PrRead, Snapshot, Tip } from "./types.ts";
import { look as lineOfCars } from "./view.ts";

export type StepOptions = Parts & {
  log: (line: string) => void;
  /** The old train runs the repo, or is about to: nothing becomes an entry and nothing new lands; a landing under way ends, and what is left of ended cars is cleaned up. */
  cleanOnly?: boolean;
};
/** `again`: the next step has something to do at once. `wakeAt`: when it has at the latest, in ms. */
export type Step = { again: boolean; /** It wrote little, so that the job has room for the next step. A landing without a car writes more than one of a car. */ light: boolean; wakeAt: number | null; queue: Loaded["queue"] };

const iso = (ms: number) => new Date(ms).toISOString();
const SETTLE_MS = [2 * 60_000, 10 * 60_000] as const;

/** One wave, the reads that let approvals in, and the writes of the intents, of what the item core hears and of the results. Null: a newer version of the service runs this repo. */
export async function step(db: Db, repo: string, o: StepOptions): Promise<Step | null> {
  let rows = await load(db, repo, o.now());
  if (!rows) return null;
  const { undelivered } = rows;
  if (undelivered) await deliver(db, repo, o.now());
  const ready = o.cleanOnly ? [] : await cleared(db, repo, rows.candidates, o.now(), true);
  if (ready.length) {
    // Another step was first, or not: the rows say who is in.
    await admit(db, rows, ready, o.now());
    rows = await load(db, repo, o.now());
    if (!rows) return null;
  }
  if (o.cleanOnly) rows = { ...rows, cleaning: true, culprits: [], train: { ...rows.train, paused: true } };
  const { queue } = rows;
  const started = o.now(), asked = asksOwn(rows, started);
  // A step that lets approvals in has no room for a landing: the next one, right after it, reads whether they land on their own CI.
  const isNext = asked.length > 0 && ready.length > 0;
  if (asked.length && !isNext) {
    const shared = await sharedHeads(db, repo, rows.entries.filter(({ id }) => asked.includes(id)));
    rows = { ...rows, asksOwn: asked.map((entry) => ({ entry, shared: shared.get(entry) ?? false })) };
  }
  // Without these the line is not looked at in this step, and nothing else changes.
  const facts = rows.train.lineLook && !rows.train.paused ? loadLineFacts(db, repo, started).catch((e: unknown) => o.log(`merge train ${repo}: whether to look at the line is not known: ${String(e)}`)) : undefined;
  const [{ outside, snapshot, expected }, line] = await Promise.all([look(db, rows, o), facts]);
  if (line) snapshot.line = line;
  const reads = { ...rows.reads, ...knownReads(outside.prs) };
  const seen: Result[] = [
    ...newTips(rows, outside), ...Object.entries(knownReads(outside.prs)).flatMap(([id, read]) => (rows!.reads[Number(id)]?.at === read.at ? [] : [{ is: "read", entry: Number(id), read } as const])),
    ...(JSON.stringify(expected) === rows.storedChecks ? [] : [{ is: "checks", expected } as const]),
    ...(outside.head.is === "known" && outside.head.value.sha !== rows.seenHead ? [{ is: "head", sha: outside.head.value.sha } as const] : []),
  ];
  const now = o.now();
  // Whom the Merge switch takes out gets no comment: Health says it once for the repo.
  const switched = new Set(Object.entries(rows.standing).flatMap(([id, now]) => (now.hold?.note === MERGE_OFF.note ? [`out:${id}`] : [])));
  const actions = decide(snapshot, now).filter((a) => a.do !== "tell" || !switched.has(a.row.key));
  const broken = rows.violation === null ? brokenBy(snapshot, actions, now) : null;
  if (broken) {
    o.log(`merge train ${repo}: ${broken}; nothing lands here until an operator sets the engine again`);
    await store.results(db, rows, [{ is: "violation", text: broken }], now);
    return { again: false, light: false, wakeAt: null, queue };
  }
  tellChecked(db, repo, snapshot, actions, now, o.log);
  const { notes } = rows;
  for (const [car, text] of heldNotes(lineOfCars(snapshot, now), actions)) if (car in notes && text !== notes[car]) seen.push({ is: "note", car, text });
  // What is known of a commit that lands without a car is stored with the car of one: from then on it is read as a car's tip is.
  for (const a of actions) if (a.do === "cars") for (const car of a.insert) {
    const own = isDirect(car, snapshot.entries) ? snapshot.own?.[car.members[0]!] : undefined;
    if (own?.is === "known") seen.push({ is: "tip", tip: tipOfOwn(own.value, snapshot.train) });
  }
  let after: Rows = rows;
  if (actions.length) {
    for (const a of actions) if (a.do !== "wait" && a.do !== "answered") o.log(`merge train ${repo}: ${lineOf(a)}`);
    const told = toldOf(rows, actions, reads, outside.head.is === "known" ? outside.head.value.sha : null);
    if (!(await store.intents(db, { ...rows, reads }, actions, now, told, seen))) {
      o.log(`merge train ${repo}: another step was first`);
      return { again: true, light: false, wakeAt: null, queue };
    }
    after = { ...rows, train: { ...rows.train, version: rows.train.version + 1 } };
    if (told.events.length || told.cars.length) await deliver(db, repo, o.now());
  }
  const wake = () => { void wakeMergeLane(db, repo, iso(o.now())).catch((e: unknown) => o.log(`merge train ${repo}: not woken: ${String(e)}`)); };
  const did = await o.act.perform(actions, rows, now, wake);
  const results = actions.length ? did : [...seen, ...did];
  if (results.length) await store.results(db, after, results, o.now());
  const again = isNext || did.some((r) => r.is === "read" || r.is === "job" || r.is === "verdict");
  const light = !undelivered && !ready.length && actions.every((a) => ["read", "wait", "answered", "car state", "job"].includes(a.do) && !(a.do === "read" && a.wait.startsWith(OWN_READ))) && !did.some((r) => r.is === "sent" || (r.is === "wait" && r.wait.startsWith("send:")));
  return { again, light, wakeAt: nextAt(rows, actions, started), queue };
}

/** By database and repo: what the last step has logged of the check of the build pods. Each later step finds the same. */
const watched = new WeakMap<Db, Map<string, Set<string>>>();
function tellChecked(db: Db, repo: string, snapshot: Snapshot, actions: readonly Action[], now: number, log: StepOptions["log"]): void {
  if (!snapshot.train.carCheck) return;
  const mine = watched.get(db) ?? watched.set(db, new Map()).get(db)!, before = mine.get(repo), found = new Set<string>();
  const say = (key: string, line: string) => { found.add(key); if (!before?.has(key)) log(`merge train ${repo}: ${line}`); };
  for (const { entry, exit } of watchedOuts(snapshot, now)) say(`${entry.id} ${exit.failure?.sha} ${exit.failure?.signature}`, `with its check of cars on, #${entry.pr} would go out: ${exit.evidence.replace(/\s+/g, " ").slice(0, 400)}`);
  for (const { sha, why } of notAsked(snapshot, actions, now)) say(`not asked ${sha}`, `car check of ${sha.slice(0, 7)}: the model is not asked whose the failure is: ${why}`);
  mine.set(repo, found);
}

/** The snapshot decide reads: the rows, with what the outside says now. */
export async function look(db: Db, rows: Rows, o: Pick<Parts, "world" | "strict" | "now">): Promise<{ outside: Outside; snapshot: Snapshot; expected: Expected }> {
  const [outside, strict] = await Promise.all([o.world.read(rows, o.now()), rows.entries.length || rows.cars.length ? o.strict(db, rows.repo, rows.train.branch).catch((e: unknown): Answer<boolean> => ({ is: "unknown", why: String(e) })) : { is: "unknown" as const, why: "nothing needs it" }]);
  // The rules are read with whether they want branches up to date. Until they were read once, no list is whole, so nothing passes.
  const names = recalledRequired(rows.repo)?.names ?? rows.expected.required;
  const required = names && [...names].toSorted();
  const expected: Expected = { ...rows.expected, required, checks: required ? withRequired(rows.expected.checks, required, [...outside.tips, ...ownChecks(outside)]) : rows.expected.checks };
  const { entries, weights, culprits, cars, verdicts, jobs, waits, told, landedToday, leftovers, train } = rows;
  return { outside, expected, snapshot: { train: { ...train, strict, expected: required ? expected.checks : [] }, entries, weights, culprits, cars, verdicts, jobs, waits, told, landedToday, leftovers, ...outside } };
}

const ownChecks = ({ own = {} }: Outside): Pick<Tip, "checks">[] => Object.values(own).flatMap((read) => (read.is === "known" ? [{ checks: { is: "known", value: read.value.checks } }] : []));

const knownReads = (prs: Outside["prs"]): Record<number, PrRead> => Object.fromEntries(Object.entries(prs).flatMap(([id, a]) => (a.is === "known" ? [[Number(id), a.value]] : [])));

/** The tips that say something new. An unknown answer never takes the place of a known one: that is how an older answer is told from a newer. */
function newTips(rows: Rows, outside: Outside): Result[] {
  const stored = new Map(rows.tips.map((t) => [t.sha, t]));
  const newer = <T>(now: Answer<T>, was: Answer<T> | undefined): Answer<T> => (now.is === "known" || was?.is !== "known" ? now : was);
  return outside.tips.flatMap((t) => {
    const was = stored.get(t.sha), touches = t.touches ?? was?.touches;
    const tip: Tip = { sha: t.sha, tree: t.tree, pull: newer(t.pull, was?.pull), checks: newer(t.checks, was?.checks), conflict: newer(t.conflict, was?.conflict), behind: newer(t.behind, was?.behind), ...(touches && { touches }) };
    const said = (x: Tip | undefined) => x && JSON.stringify([x.pull, x.checks, x.conflict, x.behind, x.touches]);
    return said(tip) === said(was) ? [] : [{ is: "tip", tip } as const];
  });
}

/** What must hold whatever the outside does (design 9.1). A text: it does not, so nothing may land. */
export function brokenBy(s: Snapshot, actions: readonly Action[], now: number): string | null {
  const line = [...s.cars, ...actions.flatMap((a) => (a.do === "cars" ? a.insert.filter((c) => c.state === "landing") : []))].filter((c) => c.kind === "train");
  const ids = new Set(line.map((c) => c.id));
  if (line.filter((c) => c.parent === null || !ids.has(c.parent)).length > 1) return "the cars in flight are not one line";
  for (const e of s.entries) {
    if (e.state === "riding" && !line.some((c) => c.id === e.carId && c.members.includes(e.id))) return `entry ${e.id} rides in a car that does not have it`;
  }
  for (const a of actions) {
    if (a.do !== "merge") continue;
    const below = new Map(line.map((c) => [c.id, c]));
    for (let car = below.get(a.car); car; car = below.get(car.parent ?? "")) for (const id of car.members) {
      const e = s.entries.find((x) => x.id === id);
      const bar = e ? landingBar(e, s.prs[id], s.train.branch, now) : "not loaded";
      if (bar !== "none") return `a merge of car ${a.car} was decided although entry ${id} may not land (${bar})`;
    }
  }
  return null;
}

/** The earliest time something is due by the clock alone. */
export function nextAt(rows: Rows, actions: readonly Action[], now: number): number | null {
  const waiting = rows.entries.filter((e) => e.state === "waiting").map((e) => e.admittedAt);
  const asked = actions.flatMap((a) => (a.do === "job" ? [a.job] : []));
  const times = [
    // The read of a red car and the look at the line change nothing here: the hold on them, which another process may take over, brings no step on.
    ...rows.waits.filter(({ what }) => !what.startsWith("job:car read:") && !what.startsWith("job:line look:")).map((w) => w.nextAt), ...(actions.some((a) => "wait" in a && a.wait !== null) ? [now + 30_000] : []),
    ...(waiting.length ? [Math.max(...waiting) + SETTLE_MS[0], Math.min(...waiting) + SETTLE_MS[1]] : []),
    // With `on` a red car waits for its read: when that wait ends, the verdicts on its single checks count.
    ...readWaitsEnd(rows.train, [...rows.jobs, ...asked]),
  ].filter((at) => at > now);
  return times.length ? Math.min(...times) : null;
}

/** An action in one line of the log. */
export function lineOf(a: Action): string {
  const { do: what, why, ...rest } = a;
  const short = a.do === "cars" ? { retire: a.retire.map((r) => r.car), insert: a.insert.map((c) => `${c.id} ${c.tip.sha.slice(0, 7)} (${c.members.length} PRs)`), waiting: a.waiting.length, losses: a.losses }
    : a.do === "job" ? { kind: a.job.kind, key: a.job.key, ...(a.job.kind === "build" ? { on: a.job.input.on.slice(0, 7), entries: a.job.input.entries.length } : {}) }
    : a.do === "tell" ? { key: a.row.key, pr: a.row.pr } : rest;
  return `${what} ${JSON.stringify(short)}: ${why}`.slice(0, 500);
}
