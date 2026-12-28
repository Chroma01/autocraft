// PRs that went out for a failure and turn out not to have caused it: they come back.
import type { Entry } from "./types.ts";
import { asCarCheck, checkedFailures, code, crateless, isAmong } from "./car-check-rules.ts";
import { failedOnce, failuresIn, goneSince, lastIsOwn, namedIn, rerunOf, testsOwnCode, type Failed } from "./checks.ts";
import { readIsComing, readMayStillCome, readWaitEnd } from "./car-read-verdicts.ts";
import { baseTrees, isLive, proof, rerun, tell, type View } from "./view.ts";

/**
 * Everything the model named them for passed when the same commit ran again, or also fails without them: in the default branch, or in a
 * car that holds them neither itself nor below. Then they did not cause it. One that went out by elimination was alone in its car, and did.
 */
export function clearByOtherCars(v: View): void {
  // Also what was repaired since, or passed in a later run: it failed without them all the same.
  const base = namedIn(v.s.tips, baseTrees(v.line.map(({ car }) => car)), v.s.train);
  const outside = [...base, ...base.map(asCarCheck)];
  for (const culprit of v.s.culprits) {
    const failure = culprit.out?.failure;
    if (!failure || failure.source === "elimination") continue;
    const tip = v.s.tips.find((one) => one.sha === failure.sha);
    const elsewhere = new Set([...outside, ...goneSince(failure.signature, tip, v.s.train)]), byPods = new Set<string>();
    for (const [at, { reading }] of v.line.entries()) {
      const cars = v.line.slice(0, at + 1).map(({ car }) => car);
      // With the same pin a car may fail by what the pin brings, and that is what they are blamed for.
      if (cars.some((car) => car.members.includes(culprit.id) || (culprit.needsPin && car.pin))) continue;
      for (const failed of reading?.failed ?? []) if (tellsApart(v, at, failed)) for (const one of failuresIn(failed.signature)) elsewhere.add(one).add(asCarCheck(one));
      const { all, brought } = checkedFailures(v, cars[at]!);
      for (const one of all) elsewhere.add(one);
      // What fails in the pods below that car too may be the pods' own, and says nothing of a failure on GitHub.
      for (const one of brought) byPods.add(one).add(crateless(one));
    }
    if (!failuresIn(failure.signature).every((one) => isAmong(elsewhere, one) || byPods.has(asCarCheck(one)))) continue;
    admitAgain(v, culprit, failure.signature, "the failure it went out for happens without it");
  }
}

/** "(build)" and the like may be anybody's: without a name a failure counts only when it is proven where it comes from. */
function tellsApart(v: View, at: number, failed: Failed): boolean {
  if (!testsOwnCode(v.line[at]?.tip)) return false;
  return failed.named || (failed.repeated && ["inside", "outside"].includes(proof(v, at, failed) ?? ""));
}

/** The model named them for a failure that then passed on the same commit: it was flaky. So the failed jobs always run once more. */
export function clearByRerun(v: View): void {
  for (const culprit of v.s.culprits) {
    const failure = culprit.out?.failure;
    const tip = v.s.tips.find((one) => one.sha === failure?.sha);
    if (failure?.source !== "model" || tip?.checks.is !== "known") continue;
    const again = rerunOf(failure.signature, tip.checks.value, v.s.train, v.now, v.summaries, readWaitEnd(v.s, tip.sha));
    // While the commit is a car's, the rerun names what hangs, and nothing else that blocks it. Later the clean-up cancels the run first.
    const hangs = v.line.some(({ car, reading }) => car.tip.sha === tip.sha && reading?.stuck.length);
    // A car that waits for its read runs nothing again (car-read-verdicts.ts), nor does a commit whose read is asked, also when its car is gone.
    const waits = v.line.some((one) => one.car.tip.sha === tip.sha && readMayStillCome(v, one)) || readIsComing(v.s, tip.sha, v.now);
    if (!waits && (again === "to start" || (again === "blocked" && hangs)))
      rerun(v, tip.sha, failedOnce(failure.signature, tip.checks.value, v.s.train), "it may be flaky, and the entry it took out innocent");
    if (again !== "passed" || !lastIsOwn(failure.signature, tip, v.s.train)) continue;
    admitAgain(v, culprit, failure.signature, "the check it went out for passed when it ran again on the same commit");
  }
}

function admitAgain(v: View, culprit: Entry, signature: string, why: string): void {
  if (v.s.entries.some((entry) => entry.pr === culprit.pr && isLive(entry))) return;
  if (v.acts.some((act) => act.do === "admit again" && act.culprit === culprit.id)) return;
  v.acts.push({ do: "admit again", culprit: culprit.id, cleared: [...culprit.cleared, signature], why });
  tell(v, `cleared:${culprit.id}`, culprit.pr, `Back in the merge train: ${why}.\n\`\`\`text\n${code(signature.trim())}\n\`\`\``, why);
}
