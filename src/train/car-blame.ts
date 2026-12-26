// Runs the check of a car in the build pods, and says whose a failure is that git can tell: a file that is not formatted. Of a failed lint or
// test the model is asked, with what the check found as the log (judge.ts diagnose).
import type { CulpritCheck } from "../merge/train/culprit-ask.ts";
import type { Reach } from "./ask.ts";
import { checkCar } from "./car-check.ts";
import { CAR_CHECK, checkOf, inShort, signatureOf, type Found } from "./car-check-rules.ts";
import { chainOf, mergesOf, type Merge } from "./chain.ts";
import { known, unknown } from "./git.ts";
import type { Rows } from "./io.ts";
import type { Done } from "./judge.ts";
import type { Answer, Entry, Job, Verdict } from "./types.ts";
import { CONFIDENT } from "./view.ts";

/** Those above the commit that the car's entries stand on. */
const above = (merges: readonly Merge[], on: string): Merge[] => { const at = merges.findIndex(({ commit }) => commit === on); return at < 0 ? [...merges] : merges.slice(0, at); };

const steps = (found: readonly Found[]) => [...Map.groupBy(found, ({ step }) => step)];
/** What the model reads, by step. */
export function foundLog(rows: Rows, sha: string): Answer<CulpritCheck["steps"]> {
  const failed = checkOf(rows.jobs, sha)?.result?.failed.filter(({ step }) => step !== "fmt") ?? [];
  if (!failed.length) return unknown(`no check of ${sha} found a failure`);
  return known(steps(failed).map(([step, all]) => ({ job: CAR_CHECK, step, tail: all.map((one) => `${inShort(one)}\n${one.text}`).join("\n\n") })));
}

/** The entries of `chain` that the car itself brings: whoever came with a car below is not blamed for this one's failure. */
export function ownEntries(rows: Rows, sha: string, chain: readonly Entry[], merges: readonly Merge[]): Entry[] {
  const own = new Set(above(merges, checkOf(rows.jobs, sha)?.input.on ?? "").map(({ merged }) => merged));
  return chain.filter((entry) => own.has(entry.sha));
}

/** What the model said, as a verdict for each set of failures: an entry is blamed for those in the files it changes, or for all when none is. */
export function apart(verdict: Verdict, rows: Rows, chain: readonly Entry[], merges: readonly Merge[]): Verdict[] {
  if (verdict.cause !== "entry") return [verdict];
  const found = checkOf(rows.jobs, verdict.sha)?.result?.failed.filter(({ step }) => step !== "fmt") ?? [];
  const why = verdict.reason.split("\n");
  const named = verdict.entries.map((id, i) => {
    const { sha } = chain.find((entry) => entry.id === id)!, files = merges.find(({ merged }) => merged === sha)?.files ?? [];
    const own = found.filter(({ file }) => file !== null && files.includes(file));
    return { id, why: why[i] ?? "", signature: signatureOf(own.length ? own : found) };
  });
  return [...Map.groupBy(named, ({ signature }) => signature)].map(([signature, all]) => ({ ...verdict, signature, entries: all.map(({ id }) => id), reason: all.map((one) => one.why).join("\n") }));
}

/**
 * The entry that alone changed a file that is not formatted. A file that two commits of the line changed, or none, may not have been
 * formatted before the entry came, and git cannot say. Nor can it when the line changes the rules of the formatter: its settings, or the
 * edition of a crate.
 */
function unformatted(sha: string, found: readonly Found[], chain: readonly Entry[], merges: readonly Merge[], own: readonly Merge[], now: number): Verdict[] {
  if (merges.some(({ files }) => files.some((path) => /(^|\/)(\.?rustfmt|Cargo)\.toml$/.test(path)))) return [];
  const blamed = found.flatMap((one) => {
    const changed = one.step === "fmt" && one.file !== null ? merges.filter(({ files }) => files.includes(one.file!)) : [];
    const entry = changed.length === 1 && own.includes(changed[0]!) ? chain.find((each) => each.sha === changed[0]!.merged) : undefined;
    return entry ? [{ entry, one }] : [];
  });
  return [...Map.groupBy(blamed, ({ entry }) => entry)].map(([entry, all]) => ({
    sha, signature: signatureOf(all.map(({ one }) => one)), cause: "entry", entries: [entry.id], confidence: 1, source: "check", at: now,
    reason: `#${entry.pr} is the only PR of the line that changes ${[...new Set(all.map(({ one }) => one.file))].slice(0, 3).join(", ")}, and it is not formatted.`,
  }));
}

/** Whom the verdicts name, for the log. Whether that takes them out is for the rules to say (car-check-rules.ts). */
export function named(rows: Rows, verdicts: readonly Verdict[]): string {
  const all = [...rows.entries, ...rows.culprits];
  const prs = new Set(verdicts.filter(({ cause, confidence }) => cause === "entry" && confidence >= CONFIDENT).flatMap(({ entries }) => entries).map((id) => `#${all.find((entry) => entry.id === id)?.pr ?? "?"}`));
  return prs.size ? `${[...prs].join(", ")} is named` : "nobody is named";
}

export async function checkJob(reach: Reach, rows: Rows, job: Extract<Job, { kind: "car check" }>, check = checkCar): Promise<Done> {
  const { sha, on } = job.input;
  const chain = chainOf(rows, sha);
  if (!chain) return unknown(`no car has the commit ${sha} any more`);
  for (const answer of (await reach.git.have([sha, on, chain.on])).values()) if (answer.is !== "known") return unknown("the commits of the car are not here");
  const merges = await mergesOf(reach, chain.on, sha), own = above(merges, on);
  const done = await check(reach, rows, job);
  if (done.is !== "known") return done;
  // A test that is in no file of the car's says nothing of its entries.
  const failed = done.value.failed.filter(({ step, file }) => step !== "tests" || own.some(({ files, merged }) => file !== null && files.includes(file) && chain.entries.some((entry) => entry.sha === merged)));
  const verdicts = unformatted(sha, failed, chain.entries, merges, own, Date.now());
  const isAsked = failed.some(({ step }) => step !== "fmt"), say = (line: string) => reach.log?.(`merge train ${rows.repo}: car check of ${sha.slice(0, 7)}: ${line}`);
  say(`${done.value.ran.join(", ") || "nothing"} ran; ${failed.length ? `${failed.length} failures: ${failed.slice(0, 5).map(inShort).join("; ")}; ${named(rows, verdicts)}${isAsked ? "; the lint and the tests are a question for the model" : ""}` : "nothing failed"}`);
  // Whether GitHub's checks fail on them as well shows how far the pods can be trusted with a test that nobody has seen pass.
  for (const one of done.value.others ?? []) if (one.isNew) {
    const prs = own.flatMap(({ files, merged }) => (one.file !== null && files.includes(one.file) ? chain.entries.filter((entry) => entry.sha === merged) : [])).map(({ pr }) => `#${pr}`);
    say(`a test that is new failed, and nobody is blamed: ${inShort(one)}, in a file that ${prs.join(", ") || "no PR of the car"} changes`);
  }
  return known([...verdicts.map((verdict) => ({ is: "verdict", verdict }) as const), { is: "job", key: job.key, result: { ...done.value, failed } }]);
}
