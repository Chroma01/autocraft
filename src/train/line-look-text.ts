// The text that a look at the whole merge line gets, from what line-look-info.ts found, within one budget: the counts and the numbers of the PRs
// are always whole; where there is no room, the titles at the end of the line go first. What people or programs wrote is quoted within lines of
// AutoCraft's own (car-read-text.ts said), so none of it can pass for one of those or end the block that the prompt puts the text in.
import type { StoredLook } from "../data/train/index.ts";
import { carReadLine } from "../merge/train/car-read-ask.ts";
import { causeLine, stepLine } from "../merge/train/line-look-ask.ts";
import { said } from "./car-read-text.ts";
import type { Naming, PinMove } from "./line-look-pins.ts";
import type { CarRead, LineEvent } from "./types.ts";

/** Characters of the whole text, about 60,000 tokens, and of its parts. What these leave is for the line. */
const TOTAL = 200_000, EVENTS = 5000, CARS = 45_000, ASIDE = 45_000, PINS = 35_000, LOOKS = 15_000;
/** Characters of a title. */
const TITLE = 140;

export type LinePr = {
  number: number; title: string; author: string; approved: { by: string; at: number } | null; weight: number | null; size: string | null;
  /** In AutoCraft's own words, each a fact that keeps the PR from landing or may soon change that. */
  notes: string[];
};
/** `why`: what keeps it out of the line, with what people said in quotes already. */
export type AsidePr = LinePr & { why: string[] };
export type CarFacts = {
  name: string; sha: string; state: string; createdAt: number; endedAt: number | null; members: number[];
  /** Those that ride in it now. */
  riding: LinePr[];
  failed: { check: string; tests: string[] }[]; out: { pr: number; reason: string; evidence: string }[]; read: CarRead | null;
};
export type LineLookFacts = {
  repo: string; now: number; events: LineEvent[];
  head: { sha: string | null; red: string[]; state: string };
  landed: { last: number | null; cars: number; prs: number; usualMs: number };
  /** Newest first. `more`: there are others in the last day. */
  cars: CarFacts[]; more: boolean; carSize: number;
  line: LinePr[]; aside: AsidePr[];
  pins: { moves: PinMove[]; more: string[]; naming: (Naming & { state: string })[] };
  /** Newest first. */
  looks: { look: StoredLook; now: string[] }[];
  missing: string[];
};

const when = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}`;
const span = (ms: number): string => (ms >= 48 * 3_600_000 ? `${Math.round(ms / 86_400_000)} days` : ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)} hours` : `${Math.round(ms / 60_000)} minutes`);
const short = (sha: string): string => sha.slice(0, 12);
const list = (prs: readonly number[]): string => prs.map((pr) => `#${pr}`).join(", ") || "none";

/** `nameOf`: how a car is called, from its commit or its id. */
export function eventLine(event: LineEvent, nameOf: (car: string) => string): string {
  switch (event.what) {
    case "car failed": return `The CI of ${nameOf(event.sha)} ended with failures.`;
    case "same failure": { const [check = "", test = ""] = event.failure.split("\n"); return `${nameOf(event.sha)} failed with ${said(test, 300)} in ${said(check)}, as did before it ${event.before.map(nameOf).join(", ")}.`; }
    case "short car": return `${nameOf(event.car)} was formed with ${event.members} of ${event.carSize} possible pull requests although approved ones wait or are set aside.`;
    case "nothing lands": return `Approved pull requests wait, and nothing has landed since ${when(event.since)}, at least three times the usual time between landings (${span(event.usualMs)}).`;
  }
}

const prLine = ({ number, title, author, approved, weight, size, notes }: LinePr): string =>
  [`#${number} ${said(title, TITLE)} by ${author}`, approved ? `approved by ${approved.by} ${when(approved.at)}` : "not approved", ...(weight === null ? [] : [`weight ${weight}`]), ...(size ? [size] : []), ...notes].join("; ");

/** Whole lines while they fit with the short forms of all that follow them. */
function fitted<T>(all: readonly T[], whole: (one: T, at: number) => string, brief: (one: T, at: number) => string, room: number): string[] {
  let left = room - all.reduce((sum, one, i) => sum + brief(one, i).length + 2, 0);
  const lines: string[] = [];
  let at = 0;
  for (; at < all.length; at++) {
    const line = whole(all[at]!, at);
    if ((left -= line.length - brief(all[at]!, at).length) < 0) break;
    lines.push(line);
  }
  return at < all.length ? [...lines, `The other ${all.length - at}, without their titles: ${all.slice(at).map((one, i) => brief(one, at + i)).join(", ")}`] : lines;
}
const cutTo = (lines: readonly string[], max: number, what: string): string[] => {
  let left = max;
  const at = lines.findIndex((line) => (left -= line.length + 1) < 0);
  return at < 0 ? [...lines] : [...lines.slice(0, at), `[${lines.length - at} more ${what} are not shown]`];
};

function carLines({ name, sha, state, createdAt, endedAt, members, riding, failed, out, read }: CarFacts): string {
  return [
    `${name}, commit ${short(sha)}: ${state}; made ${when(createdAt)}${endedAt === null ? "" : `, ended ${when(endedAt)}`}; ${members.length} pull requests: ${list(members)}`,
    ...riding.map((one) => `  ${prLine(one)}`),
    ...failed.slice(0, 12).map(({ check, tests }) => `  failed: ${said(check)}${tests.length ? `: ${tests.slice(0, 8).map((one) => said(one)).join(", ")}${tests.length > 8 ? ` and ${tests.length - 8} more` : ""}` : ""}`),
    ...(failed.length > 12 ? [`  and ${failed.length - 12} more failed checks`] : []),
    ...out.map(({ pr, reason, evidence }) => `  taken out: #${pr} (${reason}): ${said(evidence, 300)}`),
    ...(read?.answer?.causes ?? []).slice(0, 6).map((cause) => `  a model's reading of the failure: ${said(carReadLine(cause), 900)}`),
  ].join("\n");
}

function moveLines(move: PinMove): string[] {
  const head = `${move.slug}: the default branch uses commit ${short(move.from)}`;
  if ("missing" in move) return [`${head}. What came after it could not be read: ${said(move.missing)}`];
  return [
    `${head}. ${move.commits.reduce((sum, { prs }) => sum + prs.length, 0)} open pull requests need a newer one. The commits after it, oldest first; a pull request needs all up to its own:`,
    ...(move.cut ? [`  (${move.cut} commits that no pull request names are left out)`] : []),
    ...move.commits.map(({ sha, at, title, number, prs, names }) => `- ${short(sha)} ${at} ${said(title, TITLE)}${number ? ` (${move.slug}#${number})` : ""}${names.length ? `; names ${list(names)}` : ""}${prs.length ? `; needed by ${list(prs)}` : ""}`),
    ...(move.apart.length ? [`  They need a commit beside that line, which may not be on the default branch of ${move.slug}: ${list(move.apart)}`] : []),
    ...(move.unread.length ? [`  They need a commit that could not be read: ${list(move.unread)}`] : []),
  ];
}

export function layoutLine(facts: LineLookFacts): string {
  const { repo, now, head, landed, cars, line, aside, pins, looks, events, missing } = facts, byName = new Map(cars.flatMap(({ name, sha }) => [[sha, name] as const]));
  const nameOf = (car: string) => byName.get(car) ?? `a car (${short(car)})`, live = cars.filter(({ endedAt }) => endedAt === null);
  const top = [
    "===== NOW =====", `Repository ${repo}, ${when(now)} UTC. All times are UTC.`,
    `Default branch: ${head.sha ? `commit ${short(head.sha)}, ${head.state}` : "not read yet"}${head.red.length ? `; its failed checks: ${head.red.slice(0, 30).map((one) => said(one)).join(", ")}` : ""}`,
    `Landings: ${landed.last === null ? "none known" : `the last ${when(landed.last)}, ${span(now - landed.last)} ago`}; in the last 24 hours ${landed.cars} with ${landed.prs} pull requests; usual time between two: ${span(landed.usualMs)}`,
    `Cars in CI: ${live.length}, of at most ${facts.carSize} pull requests each. In line: ${line.length}. Approved and not in the line: ${aside.length}.`,
    ...missing.map((what) => `Not available: ${what}`),
    "", "===== WHY YOU ARE ASKED =====", ...cutTo(events.map((event) => `- ${eventLine(event, nameOf)}`), EVENTS, "reasons"),
  ].join("\n");
  const carPart = ["", "===== CARS OF THE LAST 24 HOURS, newest first =====", ...cutTo(cars.map(carLines), CARS, "cars"), ...(facts.more ? ["Earlier ones are not shown."] : []), ...(cars.length ? [] : ["none"])].join("\n");
  const asidePart = ["", "===== APPROVED, NOT IN THE LINE =====", ...fitted(aside, (one) => [prLine(one), ...one.why].join("; "), ({ number }) => `#${number}`, ASIDE), ...(aside.length ? [] : ["none"])].join("\n");
  const pinPart = ["", "===== PULL REQUESTS THAT NEED A NEWER DEPENDENCY =====", ...cutTo([
    ...pins.moves.flatMap(moveLines), ...(pins.more.length ? [`Not read: ${pins.more.join(", ")}`] : []),
    ...(pins.naming.length ? ["Open pull requests that name these commits, or that these commits name:"] : []), ...pins.naming.map(({ number, title, author, why, state }) => `- #${number} ${said(title, TITLE)} by ${author}; ${state}; ${why.join("; ")}`),
  ], PINS, "lines"), ...(pins.moves.length ? [] : ["none"])].join("\n");
  const lookPart = ["", "===== YOUR LAST ANSWERS, newest first. Nobody has carried the steps out =====", ...cutTo(looks.map(({ look: { requestedAt, events, result }, now }) => [
    `${when(requestedAt)}: ${events.slice(0, 5).map((event) => eventLine(event, nameOf)).join(" ")}`,
    ...(result.answer ? [...result.answer.steps.map((step) => `  step: ${said(stepLine(step), 700)}`), `  notes: ${said(result.answer.notes, 1500)}`] : ["  no answer"]), ...now.map((one) => `  since then: ${one}`),
  ].join("\n")), LOOKS, "answers"), ...(looks.length ? [] : ["none"])].join("\n");
  const title = "\n\n===== THE LINE, in the order it would ride =====\n", rest = TOTAL - [top, carPart, asidePart, pinPart, lookPart, title].reduce((sum, part) => sum + part.length + 1, 0);
  const linePart = title + (fitted(line, (one, i) => `${i + 1}. ${prLine(one)}`, ({ number }) => `#${number}`, rest).join("\n") || "none");
  return [top, linePart.slice(1), asidePart, carPart, pinPart, lookPart].join("\n");
}

/** One stored look for people to read. */
export function lineLookText({ requestedAt, events, result }: StoredLook): string {
  const lines = [`${when(requestedAt)} UTC, ${result.call === null ? "no model call" : `call ${result.call}`}`, ...events.map((event) => `  event: ${eventLine(event, (car) => `car ${short(car)}`)}`)];
  if (!result.answer) return [...lines, `  no answer: ${result.why}`].join("\n");
  const { holdsUp, steps, notes, dropped } = result.answer;
  return [
    ...lines, ...holdsUp.map((one) => `  cause: ${causeLine(one)}`), ...steps.map((one) => `  step: ${stepLine(one)}`), ...(notes ? [`  notes: ${notes.replace(/\n/g, "\n    ")}`] : []),
    ...dropped.map(({ part, why }) => `  dropped: ${part} (${why})`),
  ].join("\n");
}
