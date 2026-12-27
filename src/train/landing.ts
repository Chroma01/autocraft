// When a car lands. It carries every car below it.
import type { Car } from "./types.ts";
import { stillFails } from "./checks.ts";
import { landingBar } from "./eligible.ts";
import { isDirect } from "./io.ts";
import { ownAlone } from "./own.ts";
import { isLong } from "./retry.ts";
import { baseUnknown, entryOf, isOut, mayTry, no, pullOf, readOf, riders, tell, yes, type View } from "./view.ts";

/** Whether the default branch has the commit of a car that lands without being one: GitHub may still show its pull request open. */
function isThere(v: View, { car, tip }: View["line"][number]): boolean {
  if (!isDirect(car, v.s.entries)) return false;
  return yes(tip?.inDefault) || yes(readOf(v, car.members[0]!)?.inDefault);
}

/** A merge was asked for: did it happen? The pull request's own state is the proof, and for a contributor's commit the default branch too. */
export function finishLanding(v: View): boolean {
  const merged = v.line.findLastIndex((one) => pullOf(one.tip)?.state === "merged" || isThere(v, one));
  if (merged >= 0) {
    const cars = v.line.slice(0, merged + 1).map(({ car }) => car);
    v.acts.push({ do: "landed", cars: cars.map((car) => car.id), why: `${cars.at(-1)?.tip.sha} is merged` });
    for (const id of cars.flatMap((car) => riders(v, car))) {
      const [entry, read] = [entryOf(v, id), readOf(v, id)];
      if (!entry || !read || read.state === "merged" || read.head === entry.sha) continue;
      tell(v, `landed:${id}`, entry.pr, `${entry.sha} has landed. The PR stays open with the commits pushed after it.`, `its head is ${read.head}`);
    }
    return true;
  }
  const at = v.line.findIndex(({ car }) => car.state === "landing" || isDirect(car, v.s.entries));
  const landing = v.line[at];
  if (!landing) return false;
  // One that lands on a PR's own CI is never tested here: it ends, and its PR goes by car.
  const own = isDirect(landing.car, v.s.entries) ? entryOf(v, landing.car.members[0]!) : undefined;
  const last = v.s.waits.find((one) => one.what === `merge:${landing.car.id}`)?.last;
  const due = mayTry(v, `merge:${landing.car.id}`);
  const back = (why: string) => {
    if (!own) v.acts.push({ do: "car state", car: landing.car.id, to: "testing", why });
    // GitHub may still carry out a merge whose answer nobody has. Once the merge is due again, this step's read of the pull request shows it.
    else if (due || last?.is === "refused") v.acts.push({ do: "cars", retire: [{ car: landing.car.id, cause: "not landed" }], insert: [], waiting: riders(v, landing.car), losses: 0, why });
  };
  if (landing.tip?.pull.is !== "known") {
    // GitHub may never show it again, as when its author's account is gone. Then only the default branch can tell.
    if (own && no(landing.tip?.inDefault) && isLong(v.s.waits.find(({ what }) => what === `pull:${landing.car.tip.sha}`), v.now)) back("GitHub has not shown its pull request for long, and the default branch does not have its commit");
    return true;
  }
  const rule = mayLand(v, at);
  if (last?.is === "refused") back(`GitHub refused the merge: ${last.text}`);
  else if (rule.is === "no") back(own && pullOf(landing.tip)?.state === "closed" ? "its pull request is closed or no longer at the approved commit" : rule.why);
  else if (rule.is === "stale") readAgain(v, `read:${landing.car.id}`, `car ${landing.car.id}`, rule.entries);
  else if (rule.is === "unknown" && due) back("it is not merged, and something it needs cannot be read now");
  else if (rule.is === "yes" && due) {
    // The default branch may have moved since. Its CI is read once the merge is due again: until then the next step decides.
    const still = own && ownAlone(v.s, own, v.now);
    if (own && !v.s.own?.[own.id]) return true;
    if (still && still.is !== "yes") back(still.is === "car" ? still.why : "its PR was read too long ago");
    else merge(v, landing.car, rule, "the merge was asked for and has not happened");
  }
  return true;
}

export type Landing = { is: "yes"; pull: number; over: string[] } | { is: "no"; why: string } | { is: "stale"; entries: number[] } | { is: "unknown"; why: string };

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

/** PRs by number, the first few of a long list. */
const named = (prs: (number | undefined)[]) => `${prs.slice(0, 3).map((pr) => `#${pr}`).join(", ")}${prs.length > 3 ? ` and ${prs.length - 3} more` : ""}`;

/** The five conditions of a landing. "No" is a known fact against it. */
export function mayLand(v: View, at: number): Landing {
  const { train, rooted, landedToday, prs } = v.s;
  const one = v.line[at];
  if (!one?.reading || one.tip?.pull.is !== "known") return { is: "unknown", why: "its checks cannot be read now" };
  const pull = one.tip.pull.value;
  const { conflict, behind } = one.tip;
  const bars = v.line.slice(0, at + 1).flatMap(({ car }) => car.members).map((id) => {
    const entry = entryOf(v, id);
    return { id, pr: entry?.pr, bar: entry ? landingBar(entry, prs[id], train.branch, v.now) : ("unknown" as const) };
  });
  const exit = bars.find(({ id, bar }) => bar === "exit" || isOut(v, id));
  if (!one.reading.passes && baseUnknown(v, at)) return { is: "unknown", why: "the checks of the default branch cannot be read now" };
  if (!one.reading.passes) return { is: "no", why: "its checks do not pass" };
  if (pull?.state !== "open") return { is: "no", why: "its pull request is not open" };
  if (pull.turned) return { is: "no", why: "its runs may have tested another branch" };
  if (exit) return { is: "no", why: `${named([exit.pr])} may not land` };
  if (no(rooted)) return { is: "no", why: "the default branch was rewound under it" };
  if (yes(conflict)) return { is: "no", why: "it conflicts with the default branch" };
  if (train.paused) return { is: "no", why: "the train is paused" };
  if (train.dailyLimit !== null && landedToday >= train.dailyLimit) return { is: "no", why: "the daily limit is reached" };
  // A rule that wants branches up to date compares files: GitHub merges a pull request that lacks only commits which change none.
  const upToDate = no(train.strict) || (behind.is === "known" && behind.value !== "content");
  if (yes(train.strict) && behind.is === "known" && !upToDate) return { is: "no", why: "GitHub wants it up to date" };
  const agrees = headAgrees(v, at);
  const over = [...new Set(one.reading.over.filter(({ repeats }) => !repeats).map(({ check }) => check))].join(", ");
  if (agrees === "no" || agrees === "late") return { is: "no", why: `the default branch may have repaired ${over}, which failed here` };
  if (agrees === "wait") return { is: "unknown", why: `the default branch has not finished ${over}, which failed here` };
  const unread = bars.filter(({ bar }) => bar === "unknown").map(({ pr }) => pr);
  const open = [
    ...(agrees === "yes" ? [] : [`whether the default branch still fails ${over}`]), ...(yes(rooted) ? [] : ["whether the default branch was rewound"]),
    ...(no(conflict) ? [] : ["whether it conflicts with the default branch"]), ...(upToDate ? [] : ["whether GitHub wants it up to date"]),
    ...(unread.length ? [`whether ${named(unread)} may land`] : []),
  ];
  if (open.length) return { is: "unknown", why: `it is not known ${open.join(", ")}` };
  const stale = bars.filter(({ bar }) => bar === "stale").map(({ id }) => id);
  return stale.length ? { is: "stale", entries: stale } : { is: "yes", pull: pull.number, over: one.reading.over.map(({ check }) => check) };
}

/** `what`: what passes, and would land if these reads were not older than a minute. */
export function readAgain(v: View, wait: string, what: string, entries: number[]): boolean {
  if (!mayTry(v, wait)) return false;
  v.acts.push({ do: "read", entries, wait, why: `${what} passes, and these reads are older than a minute` });
  return true;
}

export function merge(v: View, car: Car, rule: Landing & { is: "yes" }, why: string): void {
  v.acts.push({ do: "merge", car: car.id, pull: rule.pull, sha: car.tip.sha, over: rule.over, onto: v.s.head.is === "known" ? v.s.head.value.sha : null, wait: `merge:${car.id}`, why });
}

/** Land the highest car that may land: it carries every car below it. */
export function land(v: View): boolean {
  for (const [at, { car }] of [...v.line.entries()].toReversed()) {
    if (!mayTry(v, `merge:${car.id}`)) continue;
    const rule = mayLand(v, at);
    if (rule.is === "stale" && readAgain(v, `read:${car.id}`, `car ${car.id}`, rule.entries)) return true;
    if (rule.is !== "yes") continue;
    const why = rule.over.length ? `passes; ${rule.over.join(", ")} failed only as the default branch does` : "every expected check succeeded";
    v.acts.push({ do: "car state", car: car.id, to: "landing", why });
    merge(v, car, rule, why);
    return true;
  }
  return false;
}

/** How the note of a car begins whose checks pass and that does not land (merge_batches.summary). */
export const HELD_NOTE = "Passed, but does not land";

/** The note of each car of the line after `acts`; null: nothing holds it. A car whose checks cannot be read now has none here, so its last one stays. */
export function heldNotes(v: View, acts: View["acts"]): Map<string, string | null> {
  const after: View = { ...v, acts };
  const ended = new Set(acts.flatMap((act) => (act.do === "landed" ? act.cars : act.do === "cars" ? act.retire.map(({ car }) => car) : [])));
  return new Map(v.line.flatMap(({ car, reading }, at) => {
    if (!reading || ended.has(car.id)) return [];
    const why = reading.passes ? heldBy(after, at, car) : null;
    return [[car.id, why && `${HELD_NOTE}: ${why.replace(/\s+/g, " ").slice(0, 300)}`] as const];
  }));
}

function heldBy(v: View, at: number, car: Car): string | null {
  const rule = mayLand(v, at);
  if (rule.is === "no") return rule.why;
  const last = (what: string) => v.s.waits.find((wait) => wait.what === `${what}:${car.id}`)?.last;
  const merged = last("merge");
  if (merged) return merged.is === "refused" ? `GitHub refused the merge: ${merged.text}` : `the merge did not go through: ${merged.text}`;
  if (rule.is === "unknown") return rule.why;
  return rule.is === "stale" && last("read") ? `${named(rule.entries.map((id) => entryOf(v, id)?.pr))} cannot be read again` : null;
}
