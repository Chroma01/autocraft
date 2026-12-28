// What a step tells the item core: the same events the old train sends (src/merge/train/events.ts), from the actions that were written.
import type { FailingTest } from "../item/contract.ts";
import type { CarChange, MergeEvent } from "../merge/train/events.ts";
import { CAR_CHECK, crateless, isCarCheck } from "./car-check-rules.ts";
import { failuresIn } from "./checks.ts";
import type { Rows } from "./io.ts";
import type { Action, Car, Entry, PrRead } from "./types.ts";

/** `made`: the cars the step makes, whose numbers exist only once it is written. Until then the first is -1, the next -2, and so on. */
export type Told = { events: MergeEvent[]; cars: { car: number; change: CarChange }[]; made: string[] };

/** What is told, with the numbers of the cars that were made. */
export function numbered(told: Told, numbers: Record<string, number>): Told {
  const real = (car: number) => (car < 0 ? numbers[told.made[-car - 1] ?? ""] ?? 0 : car);
  return {
    made: [], cars: told.cars.map((c) => ({ ...c, car: real(c.car) })),
    events: told.events.map((e) => ({ ...e, ...("car" in e ? { car: real(e.car) } : {}), ...(e.kind === "joined-car" ? { place: { ...e.place, car: real(e.place.car) } } : {}) }) as MergeEvent),
  };
}

/** The words of decide for a conflict that only a person may resolve (src/train/decide.ts unresolvable). */
export const PERSON_ONLY = /only a person may write/;

/** The tests a signature names, on its check (src/train/checks.ts signatureOf). */
function failing(signature: string): FailingTest[] {
  if (isCarCheck(signature)) return [...new Set(failuresIn(signature).map((one) => crateless(one).replace(/^\n(tests: )?/, "")))].map((id) => ({ id, check: CAR_CHECK }));
  const [check = "", ...tests] = signature.split("\n");
  return tests.map((id) => ({ id: id.startsWith("(") ? check : id, check }));
}

/** What the item core cannot know of a landed version whose ride its row has lost (src/item/riding.ts landedOf). */
const version = (e: Entry, now: string) => ({ approved: { login: e.approval.by, at: new Date(e.approval.at).toISOString() }, since: new Date(e.admittedAt).toISOString(), now });

/** `reads`: the newest read of each entry's PR. */
export function toldOf(rows: Rows, actions: readonly Action[], reads: Record<number, PrRead>, head: string | null = null): Told {
  const made = actions.flatMap((a) => (a.do === "cars" ? a.insert.map((c) => c.id) : []));
  const numbers: Record<string, number> = { ...rows.numbers, ...Object.fromEntries(made.map((id, i) => [id, -i - 1])) };
  const events: MergeEvent[] = [];
  const cars: Told["cars"] = [];
  const entry = new Map([...rows.entries, ...rows.culprits].map((e) => [e.id, e]));
  const item = (e: Entry) => ({ repo: rows.repo, number: e.pr });
  const moved = (id: string, change: CarChange) => { const car = numbers[id]; if (car !== undefined) cars.push({ car, change }); };
  const left = (e: Entry | undefined, reason: string) => {
    const car = e?.carId ? numbers[e.carId] : undefined;
    if (e && car !== undefined) events.push({ kind: "left-car", item: item(e), car, reason });
  };
  /** The default branch's commit that the line under an entry's car was built on. Of one in no car it is not known. */
  const builtOn = (e: Entry): string => {
    const cars = new Map(rows.cars.map((c) => [c.id, c]));
    let car = cars.get(e.carId ?? "");
    for (let below = car; below; below = cars.get(below.parent ?? "")) car = below;
    return car?.on ?? "";
  };
  const out = new Set(actions.flatMap((a) => (a.do === "out" || a.do === "landed outside" ? [a.entry] : [])));
  const gone = new Set(actions.flatMap((a) => (a.do === "cars" ? a.retire.map((r) => r.car) : a.do === "landed" ? a.cars : [])));
  const line: Car[] = [...rows.cars.filter((c) => !gone.has(c.id)), ...actions.flatMap((a) => (a.do === "cars" ? a.insert : []))].filter((c) => c.kind === "train");
  for (const a of actions) {
    if (a.do === "out") {
      const e = entry.get(a.entry);
      if (!e) continue;
      const { reason, evidence, failure } = a.exit;
      if (failure) events.push({
        kind: "ejected", item: item(e), head: e.sha, car: numbers[e.carId ?? ""] ?? 0, source: failure.source === "model" ? "model" : failure.source === "check" ? "trace" : "split",
        reason: evidence.split("\n").at(-1) ?? evidence, failing: failing(failure.signature),
      });
      else left(e, `${reason}: ${evidence}`);
      // A session may not write such a file, so the core asks a person instead.
      if (reason === "conflict" && PERSON_ONLY.test(evidence)) events.push({ kind: "refused", item: item(e), head: e.sha, reason: evidence, canClear: false });
      else if (reason === "conflict" && rows.seenHead) events.push({ kind: "needs-resolution", item: item(e), head: e.sha, base: rows.seenHead });
    } else if (a.do === "landed outside") {
      const e = entry.get(a.entry), read = reads[a.entry];
      if (e && read && read.state !== "merged" && read.head !== e.sha) {
        // The merge that brought it there is found in the history of the head.
        events.push({ kind: "left-car", item: item(e), car: numbers[e.carId ?? ""] ?? 0, reason: "its approved version is in the default branch", landed: { head: e.sha, sha: head ?? rows.seenHead ?? e.sha, base: builtOn(e) || (read.without ?? ""), ...version(e, read.head) } });
      } else left(e, "its commit is in the default branch");
    } else if (a.do === "landed") {
      const landed = rows.cars.filter((c) => a.cars.includes(c.id));
      const sha = landed.at(-1)?.tip.sha ?? "", base = landed[0]?.on ?? "";
      for (const car of landed) {
        moved(car.id, "landed");
        for (const id of car.members) {
          const e = entry.get(id), read = reads[id], number = numbers[car.id];
          if (!e || e.state !== "riding" || out.has(id)) continue;
          if (read && read.state !== "merged" && read.head !== e.sha) {
            if (number !== undefined) events.push({ kind: "left-car", item: item(e), car: number, reason: "its approved version landed", landed: { head: e.sha, sha, base, ...version(e, read.head) } });
          } else events.push({ kind: "merged", item: item(e), head: e.sha, sha, by: null });
        }
      }
    } else if (a.do === "cars") {
      for (const { car } of a.retire) moved(car, "dissolved");
      const above = new Set(a.retire.flatMap((r) => (r.cause === "car below replaced" ? [r.car] : [])));
      for (const e of a.waiting.map((id) => entry.get(id))) left(e, above.has(e?.carId ?? "") ? "the car below its own was replaced; it waits for the next car" : a.why);
      for (const car of a.insert) {
        moved(car.id, "formed");
        const number = numbers[car.id], index = line.findIndex((c) => c.id === car.id) + 1;
        if (number === undefined || !index) continue;
        for (const e of car.members.flatMap((id) => { const one = entry.get(id); return one && !out.has(id) && one.state !== "landed" && one.state !== "out" ? [one] : []; }))
          events.push({ kind: "joined-car", item: item(e), head: e.sha, car: number, place: { in: "car", car: number, index, of: line.length, minutesLeft: null } });
      }
    }
  }
  return { events, cars, made };
}
