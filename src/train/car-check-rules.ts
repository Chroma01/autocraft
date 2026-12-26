// What the train does with the check of a car in the build pods (car-check.ts), which runs beside GitHub's CI. It may take an entry out, and
// hold back a car that has not opened while the model looks for whom to blame. No car lands by it, and without a result nothing changes.
import type { Car, CarChecked, Entry, Exit, Job, Verdict } from "./types.ts";
import { brokenIn, failuresIn } from "./checks.ts";
import { culpritExit } from "./eligible.ts";
import { overdue } from "./retry.ts";
import { ask, baseTrees, CONFIDENT, excused, jobKey, pullOf, runIsOver, type View } from "./view.ts";

export type Found = CarChecked["failed"][number];
type Checking = Extract<Job, { kind: "car check" }>;
type Diagnosis = Extract<Job, { kind: "diagnosis" }>;

/** What people read as the name of this check. */
export const CAR_CHECK = "car check";
const STEPS = { fmt: "not formatted", lint: "lint", tests: "test" } as const;
/** So many of the failures make the signature, each cut to so much: it is part of a key of the database. */
const NAMED = 10, NAME_CHARS = 150;
const SHOWN = 3, LINES = 8;

/** A test by its path in the code: the logs of GitHub's checks give the crate before it. */
const testOf = (name: string) => name.trim().split(/\s+/).at(-1) ?? "";
/** The same failure on another commit reads the same, wherever in the file it is. */
const nameOf = ({ step, file, name }: Found) => `${step}: ${step === "tests" ? testOf(name) : [file, name].filter(Boolean).join(" ")}`.replace(/\s+/g, " ").slice(0, NAME_CHARS).toWellFormed();
/**
 * A signature begins with the name of the check that failed. This one begins with an empty name, which no check on GitHub has, so whatever
 * looks for its check among those of a commit finds none.
 */
export const signatureOf = (found: readonly Found[]): string => ["", ...new Set(found.slice(0, NAMED).map(nameOf))].join("\n");
export const isCarCheck = (signature: string): boolean => signature.startsWith("\n");
/** A failure of GitHub's checks, as check and test, in the words of this check. */
export const asCarCheck = (failure: string): string => `\ntests: ${testOf(failure.slice(failure.indexOf("\n") + 1))}`.slice(0, NAME_CHARS + 1).toWellFormed();
const failureOf = (one: Found) => `\n${nameOf(one)}`;

/** One check per commit, whatever became of the cars that had it. */
export const checkOf = (jobs: readonly Job[], sha: string): Checking | undefined => jobs.find((job): job is Checking => job.kind === "car check" && job.input.sha === sha);
/** All that failed in the check of this car, whoever brought it. */
const foundIn = (v: View, { tip }: Car): Found[] => { const { failed = [], others = [] } = checkOf(v.s.jobs, tip.sha)?.result ?? {}; return [...failed, ...others]; };
/** The jobs that nobody asks for without the check. */
export const isOfCheck = (job: Job): boolean => job.kind === "car check" || (job.kind === "diagnosis" && isCarCheck(job.input.signature));
/** What the check found in this car, in the form of failuresIn, and which of it the commit below the car does not have. */
export function checkedFailures(v: View, car: Car): { all: string[]; brought: string[] } {
  if (v.s.train.carCheck !== "on") return { all: [], brought: [] };
  return { all: foundIn(v, car).map(failureOf), brought: (checkOf(v.s.jobs, car.tip.sha)?.result?.failed ?? []).map(failureOf) };
}

/**
 * The failures found in a commit that an entry of the car at this place may be blamed for: not those that the default branch or a car below
 * has too, nor one that is still there after an entry went out for it, which is no longer in the line.
 */
function own(v: View, at: number, sha: string): Found[] {
  const cars = v.line.slice(0, at + 1).map(({ car }) => car), here = new Set(cars.flatMap(({ members }) => members));
  const elsewhere = new Set([
    ...cars.slice(0, -1).flatMap((car) => foundIn(v, car).map(failureOf)), ...[...excused(v.s.tips, cars, v.s.train).keys()].map(asCarCheck),
    ...v.s.verdicts.filter((one) => isCarCheck(one.signature) && one.sha !== sha && one.cause === "entry" && one.confidence >= CONFIDENT && !one.entries.some((id) => here.has(id))).flatMap(({ signature }) => failuresIn(signature)),
  ]);
  // GitHub's checks word an error in another way than the pod does, so the default branch's are compared by the file.
  const broken = brokenIn(v.s.tips, baseTrees(cars), v.s.train);
  return (checkOf(v.s.jobs, sha)?.result?.failed ?? []).filter((one) => !elsewhere.has(failureOf(one)) && !(one.step === "lint" && one.file !== null && broken.has(one.file)));
}

/** Who broke the lint or the tests, as a question for the model. Whose file is not formatted is known with the result (car-blame.ts). */
function blameOf(v: View, at: number): Diagnosis | null {
  const { sha } = v.line[at]!.car.tip;
  const isAsked = ({ step }: Found) => step !== "fmt";
  if (!own(v, at, sha).some(isAsked)) return null;
  const input = { sha, signature: signatureOf(checkOf(v.s.jobs, sha)!.result!.failed.filter(isAsked)), check: CAR_CHECK };
  const key = jobKey({ kind: "diagnosis", input });
  return v.s.jobs.find((job): job is Diagnosis => job.key === key) ?? { key, requestedAt: v.now, kind: "diagnosis", input, result: null };
}

/**
 * The lowest car that does not open yet: its failure is proven, and the model may still say whose it is. What stands on it has the failure
 * too. Once GitHub's run of a car is over nobody is asked about its check any more (askCarChecks), so nothing waits for that.
 */
export function heldFrom(v: View): number {
  if (v.s.train.carCheck !== "on") return Infinity;
  const at = v.line.findIndex((one, i) => { const blame = runIsOver(one) ? null : blameOf(v, i); return blame !== null && !blame.result && !overdue(blame, v.now); });
  return at < 0 ? Infinity : at;
}

/** Asks for the check of each car below `end`, and for whom to blame. A car that is only watched is checked once it has opened. */
export function askCarChecks(v: View, end: number): void {
  const { carCheck } = v.s.train;
  if (!carCheck) return;
  const ending = new Set(v.acts.flatMap((act) => (act.do === "cars" ? act.retire.map(({ car }) => car) : act.do === "landed" ? act.cars : [])));
  for (const [at, one] of v.line.entries()) {
    const { car, tip } = one, input = { sha: car.tip.sha, on: car.base.sha };
    if (at >= end || ending.has(car.id) || !car.members.length || runIsOver(one)) continue;
    const blame = blameOf(v, at);
    if (blame) ask(v, blame, `the check of ${input.sha} in the build pods found a failure`);
    else if (!checkOf(v.s.jobs, input.sha) && (carCheck === "on" || pullOf(tip)?.state === "open"))
      ask(v, { key: jobKey({ kind: "car check", input }), requestedAt: v.now, kind: "car check", input, result: null }, "does what its PRs change pass in the build pods?");
  }
}

/**
 * A verdict on what the check found names the entry, and the failure still counts: the commit is a car's that holds the entry, or was one's
 * on the same code as the car it rides in now. A car that passes GitHub's checks proves the build pods wrong.
 */
export function outByCheck(v: View, verdict: Verdict, entry: Entry): Exit | null {
  if (v.s.train.carCheck !== "on") return null;
  const rides = v.line.findIndex(({ car }) => car.members.includes(entry.id));
  if (rides < 0 || v.line.slice(rides).some(({ reading }) => reading?.passes)) return null;
  const { sha, signature, source, reason, confidence } = verdict;
  const found = v.line.findIndex(({ car }) => car.tip.sha === sha);
  const built = v.s.jobs.find((job) => job.kind === "build" && job.result?.tip.sha === sha);
  if (found < 0 ? built?.kind !== "build" || built.result?.base.tree !== v.line[rides]!.car.base.tree : found < rides) return null;
  const named = new Set(failuresIn(signature)), cleared = new Set(entry.cleared.flatMap(failuresIn));
  const open = own(v, found < 0 ? rides : found, sha).filter((one) => named.has(failureOf(one)) && !cleared.has(failureOf(one)));
  if (!open.length) return null;
  return culpritExit(`${textOf(open)}\n${reason.replace(/\s+/g, " ")} (confidence ${confidence})`, { sha, signature, source });
}

const place = ({ file, line }: Found) => (file ? `${file}${line === null ? "" : `:${line}`}` : null);
/** One failure in a few words. */
export const inShort = (one: Found): string => [`${STEPS[one.step]}:`, place(one), one.step === "fmt" ? null : one.name].filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 200);

/** For a place between backticks in a comment: what a pull request wrote cannot end it. */
export const code = (text: string): string => text.replace(/`+/g, "'");
/** For the author: where each failure is, and how its error begins. */
function textOf(found: readonly Found[]): string {
  const shown = found.slice(0, SHOWN).map((one) => `- \`${code(inShort(one))}\`\n\n  \`\`\`text\n${code(one.text).split("\n").slice(0, LINES).map((line) => `  ${line}`).join("\n")}\n  \`\`\``);
  const more = found.length > SHOWN ? [`and ${found.length - SHOWN} more`] : [];
  return ["A check of its car found:", ...shown, ...more].join("\n");
}

