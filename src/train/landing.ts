// When a car lands. It carries every car below it.
import type { Car } from "./types.ts";
import { stillFails } from "./checks.ts";
import { landingBar } from "./eligible.ts";
import { baseUnknown, entryOf, isOut, mayTry, no, pullOf, readOf, riders, tell, yes, type View } from "./view.ts";

/** A merge was asked for: did it happen? The pull request's own state is the only proof. */
export function finishLanding(v: View): boolean {
  const merged = v.line.findLastIndex(({ tip }) => pullOf(tip)?.state === "merged");
  if (merged >= 0) {
    const cars = v.line.slice(0, merged + 1).map(({ car }) => car);
    v.acts.push({ do: "landed", cars: cars.map((car) => car.id), why: `the pull request of ${cars.at(-1)?.tip.sha} is merged` });
    for (const id of cars.flatMap((car) => riders(v, car))) {
      const [entry, read] = [entryOf(v, id), readOf(v, id)];
      if (!entry || !read || read.state === "merged" || read.head === entry.sha) continue;
      tell(v, `landed:${id}`, entry.pr, `${entry.sha} has landed. The PR stays open with the commits pushed after it.`, `its head is ${read.head}`);
    }
    return true;
  }
  const at = v.line.findIndex(({ car }) => car.state === "landing");
  const landing = v.line[at];
  if (!landing) return false;
  if (landing.tip?.pull.is !== "known") return true;
  const back = (why: string) => v.acts.push({ do: "car state", car: landing.car.id, to: "testing", why });
  const last = v.s.waits.find((one) => one.what === `merge:${landing.car.id}`)?.last;
  const rule = mayLand(v, at);
  const due = mayTry(v, `merge:${landing.car.id}`);
  if (last?.is === "refused") back(`GitHub refused the merge: ${last.text}`);
  else if (rule.is === "no") back(rule.why);
  else if (rule.is === "stale") readAgain(v, landing.car, rule.entries);
  else if (rule.is === "unknown" && due) back("it is not merged, and something it needs cannot be read now");
  else if (rule.is === "yes" && due) merge(v, landing.car, rule, "the merge was asked for and has not happened");
  return true;
}

type Landing = { is: "yes"; pull: number; over: string[] } | { is: "no"; why: string } | { is: "stale"; entries: number[] } | { is: "unknown" };

/**
 * Whether the default branch still has every failure that this car is passed over. By a head that has moved since, only a full run of that
 * head can say so. "Wait": the run is to come. "Late": it did not come within its usual time. Meanwhile the head is merged in and tested here.
 */
export function headAgrees(v: View, at: number): "yes" | "no" | "wait" | "late" | "unknown" {
  const [one, { head, tips, train, waits }] = [v.line[at], v.s];
  const over = (one?.reading?.over ?? []).filter(({ repeats }) => !repeats);
  if (!one || !over.length) return "yes";
  if (one.tip?.behind.is !== "known" || head.is !== "known") return "unknown";
  if (one.tip.behind.value !== "content") return "yes";
  const said = over.map(({ signature }) => stillFails(signature, tips, head.value.tree, train));
  if (said.includes(false)) return "no";
  if (!said.includes(null)) return "yes";
  const usual = Math.max(...train.expected.filter(({ name }) => over.some(({ check }) => check === name)).map(({ usualMs }) => usualMs));
  const since = waits.find(({ what }) => what === `still:${one.car.tip.sha}`)?.firstAt ?? v.now;
  return v.now - since >= usual ? "late" : "wait";
}

/** The five conditions of a landing. "No" is a known fact against it. */
export function mayLand(v: View, at: number): Landing {
  const { train, rooted, landedToday, prs } = v.s;
  const one = v.line[at];
  if (!one?.reading || one.tip?.pull.is !== "known") return { is: "unknown" };
  const pull = one.tip.pull.value;
  const { conflict, behind } = one.tip;
  const bars = v.line.slice(0, at + 1).flatMap(({ car }) => car.members).map((id) => {
    const entry = entryOf(v, id);
    return { id, bar: entry ? landingBar(entry, prs[id], train.branch, v.now) : ("unknown" as const) };
  });
  const exit = bars.find(({ id, bar }) => bar === "exit" || isOut(v, id));
  if (!one.reading.passes && baseUnknown(v, at)) return { is: "unknown" };
  if (!one.reading.passes) return { is: "no", why: "its checks do not pass" };
  if (pull?.state !== "open") return { is: "no", why: "its pull request is not open" };
  if (pull.turned) return { is: "no", why: "its runs may have tested another branch" };
  if (exit) return { is: "no", why: `entry ${exit.id} may not land` };
  if (no(rooted)) return { is: "no", why: "the default branch was rewound under it" };
  if (yes(conflict)) return { is: "no", why: "it conflicts with the default branch" };
  if (train.paused) return { is: "no", why: "the train is paused" };
  if (train.dailyLimit !== null && landedToday >= train.dailyLimit) return { is: "no", why: "the daily limit is reached" };
  // A rule that wants branches up to date compares files: GitHub merges a pull request that lacks only commits which change none.
  const upToDate = no(train.strict) || (behind.is === "known" && behind.value !== "content");
  if (yes(train.strict) && behind.is === "known" && !upToDate) return { is: "no", why: "GitHub wants it up to date" };
  const agrees = headAgrees(v, at);
  if (agrees === "no" || agrees === "late") return { is: "no", why: "the default branch may have repaired what it is passed over" };
  if (agrees !== "yes") return { is: "unknown" };
  if (!yes(rooted) || !no(conflict) || !upToDate || bars.some(({ bar }) => bar === "unknown")) return { is: "unknown" };
  const stale = bars.filter(({ bar }) => bar === "stale").map(({ id }) => id);
  return stale.length ? { is: "stale", entries: stale } : { is: "yes", pull: pull.number, over: one.reading.over.map(({ check }) => check) };
}

function readAgain(v: View, car: Car, entries: number[]): boolean {
  const wait = `read:${car.id}`;
  if (!mayTry(v, wait)) return false;
  v.acts.push({ do: "read", entries, wait, why: `car ${car.id} passes, and these reads are older than a minute` });
  return true;
}

function merge(v: View, car: Car, rule: Landing & { is: "yes" }, why: string): void {
  v.acts.push({ do: "merge", car: car.id, pull: rule.pull, sha: car.tip.sha, over: rule.over, onto: v.s.head.is === "known" ? v.s.head.value.sha : null, wait: `merge:${car.id}`, why });
}

/** Land the highest car that may land: it carries every car below it. */
export function land(v: View): boolean {
  for (const [at, { car }] of [...v.line.entries()].toReversed()) {
    if (!mayTry(v, `merge:${car.id}`)) continue;
    const rule = mayLand(v, at);
    if (rule.is === "stale" && readAgain(v, car, rule.entries)) return true;
    if (rule.is !== "yes") continue;
    const why = rule.over.length ? `passes; ${rule.over.join(", ")} failed only as the default branch does` : "every expected check succeeded";
    v.acts.push({ do: "car state", car: car.id, to: "landing", why });
    merge(v, car, rule, why);
    return true;
  }
  return false;
}
