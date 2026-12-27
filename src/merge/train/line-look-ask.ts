// The input and reply of a look at the whole merge line (prompt merge.line-look): the state of the line goes in; what holds landings up, the
// steps that would help most and notes for the next look come out. All of it holds the text of pull requests, questions and other people's
// commits: untrusted data. No Node imports (the prompt registry imports this file).
import { wholeReplyJson } from "../../core/reply-json.ts";
import { isObject, listOf, numberIn, shareIn, type Raw } from "./car-read-ask.ts";
import { confidenceOf, oneLine } from "./culprit-ask.ts";

/**
 * One look. `ref` names some PRs of the line (`repo#1+2+3`). `shown`: every PR of the repo that `information` names, and what they wait for;
 * `approved`: those of them that are approved for merge. `pins`: PRs that need a newer version of one dependency than the default branch has, a list for each
 * dependency. `waits`: the PRs that wait for another one already, `[who, for whom]`. `information`: all that the model sees, cut to the budget and fenced.
 */
export type LineLookAsk = { ref: string; repo: string; approved: number[]; shown: number[]; pins: number[][]; waits: [number, number][]; information: string };
/** What a reply is read against, without the text: kept with the call, so that whoever finds it can read its reply. */
export type LineLookNames = Pick<LineLookAsk, "approved" | "shown" | "pins" | "waits">;

export type LineCause = { what: string; prs: number[]; evidence: string; confidence: number };
const DOES = ["first", "after", "repair", "ask", "report", "none"] as const;
export type LineStep = { do: (typeof DOES)[number]; prs: number[]; on: number | null; instruction: string; why: string; confidence: number };
/** `dropped`: the parts of the reply that do not count, each with the reason. */
export type LineLookAnswer = { holdsUp: LineCause[]; steps: LineStep[]; notes: string; dropped: { part: string; why: string }[] };

const CAUSES_MAX = 10, STEPS_MAX = 6;
/** PRs of one step that need nothing in common. */
export const STEP_PRS = 10;
const TEXT_CHARS = 1000, INSTRUCTION_CHARS = 2000, NOTES_CHARS = 1500, PART_CHARS = 300;

/** The information as the prompt has it: nothing in it ends its block. */
export const lineLookInformation = ({ information }: LineLookAsk): string => information.replace(/<(?=\s*(?:\/\s*)?information\b)/gi, "&lt;");

/** Whether `to` is reached from `from` along these waits. */
function leadsTo(waits: readonly (readonly [number, number])[], from: number, to: number): boolean {
  const seen = new Set([from]);
  for (const one of seen) for (const [who, whom] of waits) if (who === one) seen.add(whom);
  return seen.has(to);
}

/** The reply, or undefined when it is not one JSON object with a list of causes and one of steps. */
export function parseLineLook(text: string, ask: LineLookNames): LineLookAnswer | undefined {
  const reply = wholeReplyJson(text) as unknown;
  if (!isObject(reply) || !Array.isArray(reply.holds_up) || !Array.isArray(reply.steps)) return undefined;
  const dropped: LineLookAnswer["dropped"] = [], shown = new Set(ask.shown), approved = new Set(ask.approved), waits = [...ask.waits];
  const drop = (part: unknown, why: string) => { dropped.push({ part: oneLine(typeof part === "string" ? part : JSON.stringify(part), PART_CHARS), why }); };
  const prsOf = (given: unknown): number[] => [...new Set(listOf(given).flatMap((one) => {
    const pr = numberIn(one);
    if (typeof pr === "number" && shown.has(pr)) return [pr];
    drop(`#${String(pr)}`, "it was not shown");
    return [];
  }))];

  const holdsUp = reply.holds_up.slice(0, CAUSES_MAX).flatMap((raw): LineCause[] => {
    const confidence = isObject(raw) ? confidenceOf(shareIn(raw.confidence)) : undefined;
    if (!isObject(raw) || confidence === undefined || !oneLine(raw.what, 1)) { drop(raw, "it has no text or no confidence that can be read"); return []; }
    return [{ what: oneLine(raw.what, TEXT_CHARS), prs: prsOf(raw.prs), evidence: oneLine(raw.evidence, TEXT_CHARS), confidence }];
  });
  for (const raw of reply.holds_up.slice(CAUSES_MAX)) drop(raw, `it is one of more than ${CAUSES_MAX}`);

  const steps: LineStep[] = [];
  const stepOf = (raw: Raw): LineStep | string => {
    const what = DOES.find((one) => one === raw.do), confidence = confidenceOf(shareIn(raw.confidence));
    if (!what || confidence === undefined) return "it has no step of the list or no confidence that can be read";
    let prs = prsOf(raw.prs), on: number | null = null;
    if (what === "first" || what === "after") {
      for (const pr of prs.filter((one) => !approved.has(one))) drop(`${what} #${pr}`, "it is not approved");
      prs = prs.filter((one) => approved.has(one));
    }
    if (what === "after") {
      const given = numberIn(raw.on ?? null);
      if (typeof given !== "number" || !shown.has(given)) return "it does not say after which pull request, or names one that was not shown";
      on = given;
      if (prs.includes(on)) drop(`after #${on}: #${on}`, "a pull request cannot wait for itself");
      prs = prs.filter((one) => one !== on);
      if (prs.some((one) => leadsTo(waits, on!, one))) return "pull requests would wait for each other";
    }
    if (!prs.length && ["first", "after", "repair"].includes(what)) return "it names no pull request that it can be done with";
    if (prs.length > STEP_PRS && !ask.pins.some((group) => prs.every((one) => group.includes(one)))) return `it names more than ${STEP_PRS} pull requests that do not need the same version of a dependency`;
    if (on !== null) for (const pr of prs) waits.push([pr, on]);
    return { do: what, prs, on, instruction: oneLine(raw.instruction, INSTRUCTION_CHARS), why: oneLine(raw.why, TEXT_CHARS), confidence };
  };
  for (const raw of reply.steps) {
    const step = steps.length >= STEPS_MAX ? `it is one of more than ${STEPS_MAX}` : isObject(raw) ? stepOf(raw) : "it is no step";
    if (typeof step === "string") drop(raw, step);
    else steps.push(step);
  }
  return { holdsUp, steps, notes: typeof reply.notes === "string" ? reply.notes.trim().slice(0, NOTES_CHARS).toWellFormed() : "", dropped };
}

const percent = (n: number) => `${Math.round(n * 100)}%`;
const names = (prs: readonly number[]) => prs.map((pr) => `#${pr}`).join(", ");
export const causeLine = ({ what, prs, evidence, confidence }: LineCause): string => `${what}${prs.length ? ` (${names(prs)})` : ""} (${percent(confidence)})${evidence ? `: ${evidence}` : ""}`;
export const stepLine = ({ do: what, prs, on, instruction, why, confidence }: LineStep): string =>
  `${what}${prs.length ? ` ${names(prs)}` : ""}${on === null ? "" : `, waiting for #${on}`} (${percent(confidence)})${instruction ? `: ${instruction}` : ""}${why ? ` | because: ${why}` : ""}`;

export const SAMPLE_LINE_LOOK: LineLookAsk[] = [{
  ref: "demo-app#41+42", repo: "demo-app", approved: [41, 42, 44], shown: [39, 41, 42, 44], pins: [[42, 44]], waits: [],
  information: "Now: 2026-01-02 09:00 UTC\n\n===== WHY YOU ARE ASKED =====\n- The CI of car 12 (5d0c7a1e2b3f) ended with failures.\n\n===== THE LINE, in the order it would ride =====\n1. #41 \"Add a CSV export button\" by ann; approved by bo 2026-01-01 10:00; weight 5\n2. #42 \"Draw rounded corners\" by cy; approved by bo 2026-01-01 11:00; weight 5; rode before; needs demo-libs at 9b1f0c2d3e4a\n\n===== APPROVED, NOT IN THE LINE =====\n#44 \"Round the corners of tables\" by cy; on hold by bo since 2026-01-01 12:00; needs demo-libs at 9b1f0c2d3e4a\n\n===== NEWER DEPENDENCY VERSIONS =====\ndemo-libs: the default branch has 1a2b3c4d5e6f\n- 9b1f0c2d3e4a \"Shapes take a radius\"; needed by #42, #44; named by open #39 \"Pass the radius of a shape\" (not approved)",
}];
