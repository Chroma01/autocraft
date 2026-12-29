// The car read's input and reply (prompt merge.car-read): the failures of a red car and what the train knows about them go in; the causes
// come out, each with the next step that gets the train going again. All of it is the text of pull requests, logs and other people's
// commits: untrusted data. No Node imports (the prompt registry imports this file).
import { wholeReplyJson } from "../../core/reply-json.ts";
import { shownRepo } from "../../owners.ts";
import { confidenceOf, oneLine } from "./culprit-ask.ts";

/** One failed test, or one failed job whose log names none (`test` null). `onDefault`, `below`: whether the default branch and the car below fail so too; null: not known. */
export type CarReadFailure = { id: string; check: string; test: string | null; text: string; onDefault: boolean | null; below: boolean | null };
/**
 * One read. `ref` names the car's PRs (`repo#1+2+3`), `sha` the car's tip. `members`: the PRs of the car and of those below it. `related`:
 * every other PR of the repo that `information` shows, open or landed. `commits`: full shas of the car's range and of the upstream commits
 * shown. `information`: everything else the model sees, cut to the budget and fenced. `nonPublic`: commits, diffs or messages of a dependency
 * that is not public are in it.
 */
export type CarReadAsk = { ref: string; repo: string; sha: string; failures: CarReadFailure[]; members: number[]; related: number[]; commits: string[]; information: string; nonPublic: boolean };
/** What a reply is read against, without the texts: kept with the call, so that whoever finds it can read its reply. */
export type CarReadNames = Pick<CarReadAsk, "members" | "related" | "commits"> & { failures: Pick<CarReadFailure, "id" | "check" | "test">[] };
export type CarReadCause = {
  failures: string[]; cause: "car_pr" | "train_commit" | "incompatible_changes" | "default_branch" | "random" | "unknown"; prs: number[]; commits: string[]; why: string;
  evidence: { at: string; shows: string }[]; confidence: number;
  step: { action: "repair_pr" | "land_first" | "new_pr" | "run_again" | "ask_maintainer"; pr: number | null; instruction: string } | null;
  stepConfidence: number; missing: string;
};
export type CarReadAnswer = { causes: CarReadCause[] };

const CAUSES: readonly string[] = ["car_pr", "train_commit", "incompatible_changes", "default_branch", "random", "unknown"] satisfies CarReadCause["cause"][];
const ACTIONS: readonly string[] = ["repair_pr", "land_first", "new_pr", "run_again", "ask_maintainer"] satisfies NonNullable<CarReadCause["step"]>["action"][];
const CAUSES_MAX = 50, EVIDENCE_MAX = 10, WHY_CHARS = 1000, SHORT_CHARS = 400, STEP_CHARS = 2000;
/** The shortest name of a commit that counts, as git shortens it. */
const SHA_CHARS = 7;

/** The failures as the prompt lists them: JSON indented by one space, with `<` escaped so that no text can close the block. */
export const carReadFailures = ({ repo, sha, failures }: CarReadAsk): string => JSON.stringify({
  repo: shownRepo(repo), car: sha.slice(0, 12),
  failures: failures.map(({ id, check, test, text, onDefault, below }) => ({ id, job: check, test, text, on_the_default_branch_too: onDefault, in_the_car_below_too: below })),
}, null, 1).replace(/</g, "\\u003c");
/** The information as the prompt has it: nothing in it ends its block. */
export const carReadInformation = ({ information }: CarReadAsk): string => information.replace(/<(?=\s*(?:\/\s*)?information\b)/gi, "&lt;");

// The same answer written differently: "#41" or "41" for 41, "f1" for "F1", "0.9" for 0.9, a commit that ends in "…".
export const numberIn = (v: unknown): unknown => (typeof v === "string" && /^\s*#?\d{1,9}\s*$/.test(v) ? Number(v.replace("#", "")) : v);
export const shareIn = (v: unknown): unknown => (typeof v === "string" && /^\s*(?:0|1|[01]?\.\d+)\s*$/.test(v) ? Number(v) : v);
const shaIn = (v: unknown): string => (typeof v === "string" ? v.trim().replace(/(?:…|\.{3})$/, "").toLowerCase() : "");

export type Raw = Record<string, unknown>;
export const isObject = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
export const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** One cause, held to what the call was asked and shown: a cause that names anything else is unknown, and never another pull request's. */
function causeOf(raw: Raw, ask: CarReadNames): CarReadCause {
  const strange: string[] = [];
  const kept = <T>(given: unknown, what: string, find: (one: unknown) => T[]): T[] => [...new Set(listOf(given).flatMap((one) => {
    const found = find(one);
    if (!found.length) strange.push(`${what} ${oneLine(String(one), 80)}`);
    return found;
  }))];
  const shown = new Set([...ask.members, ...ask.related]);
  const known = (one: unknown) => { const pr = numberIn(one); return isShown(pr) ? [pr] : []; };
  const isShown = (one: unknown): one is number => typeof one === "number" && shown.has(one);
  // The job or the test may stand for the failure's id.
  const failures = kept(raw.failures, "the failure", (one) => {
    const byId = ask.failures.filter(({ id }) => typeof one === "string" && id === one.trim().toUpperCase());
    return (byId.length ? byId : ask.failures.filter(({ check, test }) => one === check || (test !== null && one === test))).map(({ id }) => id);
  });
  const prs = kept(raw.prs, "the pull request", known);
  const commits = kept(raw.commits, "the commit", (one) => {
    const name = shaIn(one), found = name.length >= SHA_CHARS ? ask.commits.filter((sha) => sha.startsWith(name)) : [];
    return found.length === 1 ? found : [];
  });
  const next = isObject(raw.next_step) && ACTIONS.includes(raw.next_step.action as string) ? raw.next_step : null;
  const pr = numberIn(next?.pr ?? null);
  if (pr !== null && !isShown(pr)) strange.push(`the pull request ${oneLine(String(pr), 80)}`);
  const cause = CAUSES.includes(raw.cause as string) ? (raw.cause as CarReadCause["cause"]) : null, confidence = confidenceOf(shareIn(raw.confidence));
  const why = oneLine(raw.why, WHY_CHARS), missing = oneLine(raw.missing, SHORT_CHARS);
  const evidence = listOf(raw.evidence).filter(isObject).slice(0, EVIDENCE_MAX).map(({ at, shows }) => ({ at: oneLine(at, SHORT_CHARS), shows: oneLine(shows, SHORT_CHARS) }));
  const wrong = strange.length ? `The answer names what it was not shown: ${strange.slice(0, 5).join(", ")}.` : cause === null || confidence === undefined ? "The answer gives no cause or no confidence that can be read."
    : cause !== "unknown" && !failures.length ? "The answer names no failure."
    : cause === "car_pr" && !(prs.length && prs.every((one) => ask.members.includes(one))) ? "The answer blames a pull request of the train and names none, or another one." : null;
  if (wrong || cause === null || confidence === undefined) return { failures, cause: "unknown", prs: [], commits: [], why, evidence, confidence: 0, step: null, stepConfidence: 0, missing: `${wrong} ${missing}`.trim() };
  const names = cause !== "random" && cause !== "unknown";
  return {
    failures, cause, prs: names ? prs : [], commits: names ? commits : [], why, evidence, confidence,
    step: next && { action: next.action as NonNullable<CarReadCause["step"]>["action"], pr: isShown(pr) ? pr : null, instruction: oneLine(next.instruction, STEP_CHARS) },
    stepConfidence: next ? (confidenceOf(shareIn(raw.step_confidence)) ?? 0) : 0, missing,
  };
}

/** The reply, or undefined when it is not one JSON object with a list of causes. */
export function parseCarRead(text: string, ask: CarReadNames): CarReadAnswer | undefined {
  const reply = wholeReplyJson(text) as unknown;
  if (!isObject(reply) || !Array.isArray(reply.causes) || reply.causes.length > CAUSES_MAX || !reply.causes.every(isObject)) return undefined;
  return { causes: reply.causes.map((one) => causeOf(one, ask)) };
}

const percent = (n: number) => `${Math.round(n * 100)}%`;
/** One cause in one line, for the log. */
export function carReadLine({ failures, cause, prs, commits, why, confidence, step, stepConfidence, missing }: CarReadCause): string {
  const named = [...prs.map((pr) => `#${pr}`), ...commits.map((sha) => sha.slice(0, 12))].join(", ");
  const next = step ? `next: ${step.action}${step.pr === null ? "" : ` #${step.pr}`} (${percent(stepConfidence)}): ${step.instruction}` : "no next step";
  return `${failures.join(", ") || "no failure"}: ${cause}${named ? ` ${named}` : ""} (${percent(confidence)}): ${why.slice(0, 300)} | ${next.slice(0, 400)}${missing ? ` | missing: ${missing.slice(0, 200)}` : ""}`;
}

export const SAMPLE_CAR_READ: CarReadAsk[] = [{
  ref: "demo-app#41+42", repo: "demo-app", sha: "5d0c7a1e2b3f4a5968778695a4b3c2d1e0f91827",
  failures: [{ id: "F1", check: "ci / test", test: "table::tests::empty_sheet", text: "thread 'table::tests::empty_sheet' panicked at src/table.rs:88: called `Option::unwrap()` on a `None` value", onDefault: false, below: null }],
  members: [41, 42], related: [39], commits: ["5d0c7a1e2b3f4a5968778695a4b3c2d1e0f91827", "9b1f0c2d3e4a5b6c7d8e9f00112233445566778a"],
  information: "===== COMMITS OF THE TRAIN, in order =====\n9b1f0c2d3e4a #41 \"Add a CSV export button\" (src/export.rs)\n@@ -10,2 +10,3 @@\n+pub fn export_csv(t: &Table) -> String { t.first().unwrap().join(\",\") }\n5d0c7a1e2b3f #42 \"Return None for a sheet with no rows\" (src/table.rs)\n@@ -86,3 +86,3 @@\n-    fn first(&self) -> Option<&Row> { Some(self.rows.first().unwrap_or(&EMPTY)) }\n+    fn first(&self) -> Option<&Row> { self.rows.first() }\n\n===== OPEN PULL REQUESTS OUTSIDE THE TRAIN =====\n#39 \"Test the empty sheet\" (open; no approving review) because it changes src/table.rs", nonPublic: false
}];
