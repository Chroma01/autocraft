// What one model call gets to say what holds the landings of a repo up: the whole merge line, the cars of the last day, the approved PRs that
// are not in line, the dependency versions that PRs wait for, and what became of the last looks. This file reads it, in a few waves of rows of
// which each kind takes one statement however long the line is, and the history of a few dependencies from their clones; line-look-text.ts puts
// it into the budget. A part that git has no answer for is named as missing.
import { loadRepoDeps, openPrPins } from "../data/deps/index.ts";
import { approvedUnqueued, loadItemRows, openQuestionsOf, parkedLines } from "../data/item/index.ts";
import { loadItems, loadLatestMainHeads, loadMainCiAt, loadRepos, refKey } from "../data/mirror/index.ts";
import { liveTasksMany } from "../data/task/index.ts";
import { carDetails, lineRows } from "../data/train/index.ts";
import { consumerVisible } from "../deps/consumers.ts";
import { relationsOf } from "../deps/relations.ts";
import { mergeApproved, WAIT_TABLE, WEIGHT_DEFAULT } from "../item/contract.ts";
import { commandsText } from "../item/line.ts";
import type { LineLookAsk } from "../merge/train/line-look-ask.ts";
import { shownRepo } from "../owners.ts";
import type { Reach } from "./ask.ts";
import { bounded } from "./car-read-info.ts";
import { cleanName } from "./car-read-failures.ts";
import { said } from "./car-read-text.ts";
import { inLine } from "./decide.ts";
import { known, unknown } from "./git.ts";
import type { Rows } from "./io.ts";
import { pinsAhead } from "./line-look-pins.ts";
import { usualGap } from "./line-look-rules.ts";
import { layoutLine, type AsidePr, type CarFacts, type LinePr } from "./line-look-text.ts";
import { inTurn } from "./turns.ts";
import type { Answer, Check, LineEvent } from "./types.ts";
import { look as lineOf, resolutionOf } from "./view.ts";

const DAY_MS = 24 * 60 * 60_000;
/** Cars and looks that are shown, and PRs that name the call. */
const CARS = 20, LOOKS = 3, REF = 25;

/** What the last run of each check failed with, as last stored. */
const failedOf = (checks: readonly Check[]): CarFacts["failed"] => checks.flatMap(({ name, attempts }) => {
  const last = attempts.findLast(({ state }) => state === "failed" || state === "timed out" || state === "success");
  return last && last.state !== "success" ? [{ check: cleanName(name), tests: last.failure?.is === "known" ? last.failure.value.tests.map(cleanName) : [] }] : [];
});
const day = (at: string | number): string => new Date(at).toISOString().slice(0, 16).replace("T", " ");

export async function lineLookAsk(reach: Reach, rows: Rows, events: readonly LineEvent[]): Promise<Answer<LineLookAsk>> {
  try {
    return known(await read(bounded(reach), rows, events, Date.now()));
  } catch (error) {
    return unknown(error);
  }
}

async function read(reach: Reach, rows: Rows, events: readonly LineEvent[], now: number): Promise<LineLookAsk> {
  const { db } = reach, { repo } = rows, keysOf = (numbers: Iterable<number>) => [...new Set(numbers)].map((number) => ({ repo, number }));
  const v = lineOf({ ...rows, prs: {}, head: unknown("not read"), rooted: unknown("not read") }, now);
  const waiting = inTurn(v, inLine(v, rows.entries.filter(({ state }) => state === "waiting")));

  const [train, unqueued, openPins, deps, heads, repos] = await db.together(() => Promise.all([
    lineRows(db, repo, { day: now - DAY_MS, exits: now - 2 * DAY_MS }, { cars: CARS, looks: LOOKS }), approvedUnqueued(db, repo), openPrPins(db, repo), loadRepoDeps(db, { repos: [repo] }), loadLatestMainHeads(db, [repo]), loadRepos(db, { all: true }),
  ]));
  const cars = train.cars.slice(0, CARS), head = heads.get(repo)?.head_sha ?? rows.seenHead;
  // What a private repository says goes into no answer about a public one.
  const isVisible = (key: string) => key === repo || consumerVisible(repos.get(repo)?.visibility, repos.get(key)?.visibility);
  const riding = new Set(rows.entries.filter(({ state }) => state === "riding").map(({ pr }) => pr)), inLineNow = new Set([...riding, ...waiting.map(({ pr }) => pr)]);
  const lastExit = new Map(train.exits.map((one) => [one.pr, one]));
  const outside = [...new Set([...unqueued.map(({ number }) => number), ...lastExit.keys()])].filter((pr) => !inLineNow.has(pr));
  const ofSteps = train.looks.flatMap(({ result }) => result.answer?.steps.flatMap(({ prs, on }) => [...prs, ...(on === null ? [] : [on])]) ?? []);
  const own = keysOf([...inLineNow, ...outside]), all = keysOf([...inLineNow, ...outside, ...ofSteps]);

  const [[{ prs: prOf, checks, numbers }, ci, items, shapes, states, questions, tasks, parked], relations, pins] = await Promise.all([
    db.together(() => Promise.all([
      carDetails(db, repo, [...new Set(cars.flatMap(({ members }) => members))], [...cars.map(({ sha }) => sha), ...(head ? [head] : [])], cars.map(({ id }) => id)), loadMainCiAt(db, head ? [{ repo, sha: head }] : []),
      loadItems(db, all, "card"), loadItems(db, own, "pr"), loadItemRows(db, all), openQuestionsOf(db, own), liveTasksMany(db, own), parkedLines(db, repo, outside),
    ])),
    relationsOf(db, own, isVisible), pinsAhead(reach, db, repo, deps, openPins, isVisible),
  ]);
  const named = await loadItemRows(db, keysOf(pins.naming.map(({ number }) => number)));

  const at = (number: number) => refKey(repo, number), nameOf = (car: { id: string; sha: string }) => (numbers.has(car.id) ? `car ${numbers.get(car.id)}` : `car ${car.sha.slice(0, 7)}`);
  const needs = new Map(pins.moves.flatMap((move) => ("missing" in move ? [] : move.commits.flatMap(({ sha, prs }) => prs.map((pr) => [pr, `needs ${move.slug} at ${sha.slice(0, 12)}`] as const)))));
  const conflicts = new Map(rows.jobs.flatMap((job) => (job.kind === "build" ? job.result?.conflicts ?? [] : [])).filter((met) => resolutionOf(rows.jobs, met) === null).map((met) => [met.entry, met]));
  const waits: [number, number][] = [];
  const prOfLine = (number: number, entry = rows.entries.findLast((one) => one.pr === number && (one.state === "waiting" || one.state === "riding"))): LinePr => {
    const item = items.get(at(number)), shape = shapes.get(at(number)), row = states.get(at(number)), conflict = entry && conflicts.get(entry.id);
    const on = (relations.get(at(number))?.waitsOn ?? []).filter(({ state }) => state === "open" || state === "unknown");
    for (const { item: other } of on) if (other.repo === repo) waits.push([number, other.number]);
    const approved = entry?.approval ?? (row?.approved && mergeApproved(row) ? { by: row.approved.login, at: Date.parse(row.approved.at) } : null);
    return {
      number, title: item?.title ?? "", author: item?.author ?? "?", approved, weight: rows.weights[number] ?? row?.weight ?? WEIGHT_DEFAULT,
      size: shape && shape.additions !== null ? `+${shape.additions} -${shape.deletions ?? 0}${shape.changed_files === null ? "" : ` in ${shape.changed_files} files`}` : null,
      notes: [
        ...(entry?.rode && entry.state === "waiting" ? ["was in a car before"] : []),
        ...(conflict ? [conflict.personOnly ? "conflicts with the line in a file that only a person may write" : "conflicts with what is before it in the line"] : []),
        ...(shape?.mergeable === "CONFLICTING" ? ["conflicts with the default branch"] : []),
        ...(tasks.get(at(number)) ?? []).filter(({ pushes }) => pushes).map(({ kind, state, createdAt }) => `AutoCraft works on it: ${kind}, ${state}, since ${day(createdAt)}`),
        ...on.map(({ item: other, state }) => `waits for ${other.repo === repo ? "" : shownRepo(other.repo)}#${other.number}${state === "open" ? "" : ", whose state is not known"}`),
        ...(needs.has(number) ? [needs.get(number)!] : []),
      ],
    };
  };

  const line = waiting.map((entry) => prOfLine(entry.pr, entry));
  const isOpen = (number: number) => items.get(at(number))?.state === "OPEN", isApproved = (number: number) => { const row = states.get(at(number)); return !!row && mergeApproved(row); };
  const exitOf = (number: number) => { const exit = lastExit.get(number); return exit ? [`left the line ${day(exit.at)} (${exit.reason}): ${said(exit.evidence, 300)}`] : []; };
  const aside = outside.filter((number) => isOpen(number) && isApproved(number)).map((number): AsidePr => {
    const row = states.get(at(number))!, question = questions.get(at(number)), { parked: hold, wait } = row;
    return { ...prOfLine(number, undefined), why: [
      ...(hold ? [`${hold.kind === "hold" ? "on hold" : "in the backlog"} by ${hold.by} since ${day(hold.at)}${parked.has(number) ? `: ${said(parked.get(number)!, 300)}` : ""}`] : []),
      ...(question ? [`AutoCraft has asked since ${day(question.askedAt)}: ${said(question.text, 600)}${question.recommendation.length ? `, and recommends: ${said(commandsText(question.recommendation), 200)}` : ""}`] : []),
      ...(wait ? [`waits since ${day(wait.since)} for: ${said(WAIT_TABLE[wait.kind].waitsFor)}`] : []),
      ...(!hold && !question && !wait ? [`its state: ${row.state}`] : []), ...exitOf(number),
    ] };
  });

  const placeOf = new Map(waiting.map(({ pr }, i) => [pr, i + 1])), isAside = new Set(aside.map(({ number }) => number));
  const nowOf = (number: number): string => {
    const item = items.get(at(number)), row = states.get(at(number));
    const now = item?.state === "MERGED" ? `landed${item.merged_at ? ` ${day(item.merged_at)}` : ""}` : item?.state === "CLOSED" ? "closed" : riding.has(number) ? "in a car" : placeOf.has(number) ? `number ${placeOf.get(number)} in the line`
      : isAside.has(number) ? `approved, not in the line${row?.parked ? ", on hold" : questions.has(at(number)) ? ", asked about" : ""}` : item ? "open, not approved" : "not known";
    return `#${number} ${now}`;
  };
  const carFacts = cars.map((car): CarFacts => {
    const placed = v.line.find((one) => one.car.id === car.id), passes = placed?.reading?.passes, stored = placed?.tip?.checks.is === "known" ? placed.tip.checks.value : checks.get(car.sha) ?? [];
    return {
      name: nameOf(car), sha: car.sha, riding: placed ? car.members.flatMap((id) => { const pr = prOf.get(id); return pr !== undefined && riding.has(pr) ? [prOfLine(pr)] : []; }) : [],
      createdAt: car.createdAt, endedAt: car.endedAt, members: car.members.flatMap((id) => prOf.get(id) ?? []), read: train.reads.get(car.sha) ?? null, failed: car.state === "landed" ? [] : failedOf(stored),
      state: car.state === "landed" ? "landed" : car.state === "retired" ? `ended without landing (${car.endCause ?? "no cause"})` : passes ? "its CI passed, not landed yet" : placed?.reading?.ended ? "its CI ended with failures" : "in CI",
      out: train.exits.filter(({ lastCar }) => lastCar === car.id).map(({ pr, reason, evidence }) => ({ pr, reason, evidence })),
    };
  });

  const main = head ? ci.get(`${repo}@${head}`) : undefined, failing = main ? (JSON.parse(main.failing) as { name: string }[]).map(({ name }) => cleanName(name)) : [];
  const dayLanded = new Set(train.landed.filter((one) => one >= now - DAY_MS));
  const information = layoutLine({
    repo: shownRepo(repo), now, events: [...events], head: { sha: head, state: main ? `its CI: ${main.state}` : "its CI is not known", red: [...new Set([...failing, ...failedOf(head ? checks.get(head) ?? [] : []).flatMap(({ tests }) => tests)])] },
    landed: { last: train.landed[0] ?? null, cars: dayLanded.size, prs: train.landedPrs, usualMs: usualGap(train.landed) },
    cars: carFacts, more: train.cars.length > CARS, carSize: rows.train.carSize, line, aside,
    pins: { ...pins, naming: pins.naming.map((one) => { const row = named.get(at(one.number)); return { ...one, state: inLineNow.has(one.number) ? "in the line" : row && mergeApproved(row) ? "approved, not in the line" : "open, not approved" }; }) },
    looks: train.looks.map((look) => ({ look, now: [...new Set(look.result.answer?.steps.flatMap(({ prs, on }) => [...prs, ...(on === null ? [] : [on])]))].slice(0, 40).map(nowOf) })),
    missing: pins.moves.flatMap((move) => ("missing" in move ? [`the history of ${move.slug}`] : [])),
  });

  const approved = [...riding, ...line.map(({ number }) => number), ...isAside], groups = pins.moves.flatMap((move) => ("missing" in move ? [] : [move.commits.flatMap(({ prs }) => prs)])).filter(({ length }) => length > 1);
  const shown = new Set([...approved, ...carFacts.flatMap(({ members, out }) => [...members, ...out.map(({ pr }) => pr)]), ...groups.flat(), ...pins.naming.map(({ number }) => number), ...waits.flat(), ...ofSteps]);
  return { ref: `${repo}#${approved.slice(0, REF).join("+")}`, repo, approved: [...new Set(approved)], shown: [...shown], pins: groups, waits, information };
}
