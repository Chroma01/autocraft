// Whose turn it is to ride. A verdict on a car that is gone proves nothing about the code of today, so it takes nobody out (`stands` in
// decide.ts). But the entry it names would likely break the next car too, with everyone in it.
import { isCarCheck } from "./car-check-rules.ts";
import { failuresIn, goneSince, namedIn } from "./checks.ts";
import type { Entry } from "./types.ts";
import { CONFIDENT, baseTrees, type View } from "./view.ts";

/**
 * When a verdict on a car that is gone last named this entry for a failure that nothing speaks against yet. What the code under that car
 * or the default branch fails too, or passed when it ran again, is not the entry's; of a broken machine the model knows nothing.
 */
function suspectedAt(v: View, entry: Entry): number | null {
  const { verdicts, jobs, tips, train, head } = v.s;
  const at = verdicts.filter((verdict) => {
    const { sha, signature, cause, confidence, entries } = verdict;
    if (cause !== "entry" || confidence < CONFIDENT || !entries.includes(entry.id) || entry.admittedAt >= verdict.at) return false;
    if (isCarCheck(signature) || signature.endsWith("\n(setup)") || v.line.some(({ car }) => car.tip.sha === sha)) return false;
    const built = jobs.flatMap((job) => (job.kind === "build" && job.result?.tip.sha === sha ? [job.result] : []))[0];
    const trees = [...baseTrees(v.line.map(({ car }) => car)), ...(head.is === "known" ? [head.value.tree] : []), ...(built ? [built.base.tree, ...(built.sync ? [built.sync.tree] : [])] : [])];
    const other = new Set([...entry.cleared.flatMap(failuresIn), ...namedIn(tips, trees, train), ...goneSince(signature, tips.find((tip) => tip.sha === sha), train)]);
    return failuresIn(signature).some((one) => !other.has(one));
  }).map((verdict) => verdict.at);
  return at.length ? Math.max(...at) : null;
}

/**
 * Of the entries that can ride, in their order, those of the next car. A suspected one comes after all who waited when it was named, and
 * then rides alone: the run of that car takes it out or lands it. Those who came later wait for that one car only.
 */
export function inTurn(v: View, ready: Entry[]): Entry[] {
  const suspected = new Map(ready.flatMap((entry) => { const at = suspectedAt(v, entry); return at === null ? [] : [[entry.id, at] as const]; }));
  const others = ready.filter(({ id }) => !suspected.has(id));
  const next = ready.find(({ id }) => suspected.has(id) && !others.some(({ admittedAt }) => admittedAt < suspected.get(id)!));
  return next ? [next] : others;
}
