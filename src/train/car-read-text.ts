// The text that the read of a failed car gets, from what car-read-info.ts found: what matters for the failures first, all of it within one
// budget, and the list of every commit's files whatever is cut. Every line of what people or programs wrote begins with a space, so none of it
// can pass for a line of AutoCraft's own, and no closing tag is left in it, so none can end the block that the prompt puts the text in.
import { posix } from "node:path";
import { carReadFailures, type CarReadFailure } from "../merge/train/car-read-ask.ts";
import { plain } from "./car-logs.ts";
import { cleanName, type Seen } from "./car-read-failures.ts";
import { LOCK, type Change, type Diff, type Hunk, type Move, type Resolution, type Source } from "./car-read-git.ts";

/** Characters of the whole text with the prompt's list of the failures, about 90,000 tokens, and of its parts. What the other parts leave is for the train's diffs. */
const TOTAL = 300_000, DIFFS = [30_000, 160_000] as const, SOURCES = 45_000, FILES = 40_000, UPSTREAM = 30_000, UPSTREAM_TITLES = 20_000, RELATED = 16_000, MAIN = 10_000, RESOLUTIONS = 8000;
/** Of one commit's or pull request's diff, of one hunk (in a file that failed, and in another), and of a description. */
const OF_CAR = 24_000, OF_UPSTREAM = 12_000, OF_RELATED = 8000, OF_NEAR = 6000, OF_HUNK = 3000, DESCRIPTION = 1200;
/** Commits whose description is shown. */
const LEADERS = 8;
/** What a hunk in the file that failed scores at least. */
const NEAR = 60;

export type Item = { number: number; title: string; body: string; author: string };
export type TrainChange = Change & {
  car: number; pr: Item | null; moves: Move[]; resolution: Resolution | null;
  /** Of a merge that brings no pull request of the train: the commits of the default branch that came with it (the last ones if `isBroughtCut`); null: not read. */
  brought?: Change[] | null; isBroughtCut?: boolean;
};
export type Upstream = Move & ({ missing: string } | { changes: Change[]; /** How many there are; `changes` may be the last of them. */ all: number; /** Commits of the old version that the new one lacks. */ lost: number; messages: Map<string, string> });
export type Related = Item & { approved: boolean; inLine: boolean; /** With what people wrote in quotes. */ why: string[]; moves: Move[] } & Diff;
export type Facts = {
  repo: string; sha: string; on: string; /** How the CI of the default branch's commit under the train stands. */ base: string;
  /** From the bottom to the top. */
  cars: { sha: string; prs: number[]; state: string }[];
  failures: CarReadFailure[]; seen: Seen[]; more: string[]; sources: (Source | null)[]; /** Whether git could look for the failed tests by name. */ searched: boolean;
  changes: TrainChange[]; /** Pull requests whose commits came with others. */ contained: number[];
  last: { path: string; changes: Change[] }[]; /** Files that failed and are not in `last`. */ unlisted: number;
  main: Change[] | null; /** `main` has only the last ones. */ mainCut: boolean;
  moves: Upstream[]; related: Related[]; /** Others that may belong to these and are not shown. */ hidden: number;
  /** What the manifests and lockfiles (`lock`) say between the two commits; null: too long to read. */
  net: { lock: Hunk[] | null } | null;
  /** Whether git could compare the merges with automatic ones. */
  resolved: boolean;
};

const tagless = (text: string): string => text.replaceAll("</", "<\\/");
const quoted = (text: string): string => tagless(plain(text).trimEnd().toWellFormed()).split(/[\n\u2028\u2029]/).map((line) => ` ${line}`).join("\n");
/** What people or programs wrote, in a line of AutoCraft's own. */
export const said = (text: string, max = 200): string => {
  const line = plain(text.slice(0, 2 * max)).replace(/\s+/g, " ").trim();
  return tagless(JSON.stringify(line.length > max || text.length > 2 * max ? `${line.slice(0, max).toWellFormed()}…` : line.toWellFormed()));
};
const pathOf = (path: string): string => said(path, 300);
const nameOf = (text: string): string => said(cleanName(text), 300);
const short = (sha: string): string => sha.slice(0, 12);
const cut = (text: string, max: number, what: string): string => (text.length <= max ? text : `${text.slice(0, max)}\n[${what} cut, ${text.length - max} more characters]`);
/** Without the comments that a template leaves in it. */
const described = (body: string): string => body.replaceAll("\r", "").split("<!--").map((part, i) => (i === 0 ? part : part.includes("-->") ? part.slice(part.indexOf("-->") + 3) : "")).join("").replace(/\n{3,}/g, "\n\n").trim();

const STOP = new Set("self None Some true false assert assert_eq unwrap expect clone into from with that this then when which only have json crate super tests test must should value values impl struct enum match return else where String Option Result Self move const function export import async await null undefined".split(" "));
/** The words of a text, and under "~" the parts of those that are put together. */
function wordsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of text.match(/[A-Za-z_]\w{3,}/g) ?? []) {
    if (STOP.has(word) || out.has(word)) continue;
    out.add(word);
    for (const part of word.match(/[A-Z]?[a-z]{4,}/g) ?? []) if (!STOP.has(part.toLowerCase())) out.add(`~${part.toLowerCase()}`);
  }
  return out;
}
const TESTS = /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:_|\.|-)(?:tests?|spec)\.\w+$/;

type Titled = Pick<Change, "hunks" | "partly" | "title" | "subject">;
/** The words of one failure, or of those with the same code, by weight, and the file of that code. */
type Focus = { weights: Map<string, number>; path: string | null };
/** Failures that are ranked for by themselves; those after them share the last place. */
const FOCUSES = 12;

const isNewTest = ({ path, isNew }: Hunk): boolean => isNew && TESTS.test(path);

/** How much a hunk may have to do with each failure: by the rare words it shares with it and its code, and by its file. */
export class Rank {
  readonly focuses: readonly Focus[];
  /** The files that failed. */
  private readonly near: ReadonlySet<string>;
  private readonly titles = new Map<string, Set<string>>();
  private readonly read = new WeakMap<Hunk, { all: Set<string>; changed: Set<string>; path: Set<string> }>();
  constructor(seen: readonly Seen[], sources: readonly (Source | null)[], near: ReadonlySet<string>, hunks: readonly Hunk[]) {
    this.near = near;
    const of = new Map<string, number>();
    for (const hunk of hunks) for (const word of this.wordsIn(hunk).all) of.set(word, (of.get(word) ?? 0) + 1);
    const places = [...new Set(seen.map(({ check }, i) => sources[i]?.path ?? `\n${check}`))].slice(0, FOCUSES);
    this.focuses = places.map((place, at) => {
      const weights: Focus["weights"] = new Map(), path = place.startsWith("\n") ? null : place;
      const add = (weight: number, text: string) => {
        for (const word of wordsOf(text)) {
          const count = of.get(word);
          if (count) weights.set(word, Math.max(weights.get(word) ?? 0, weight * (word[0] === "~" ? 0.4 : 1) * Math.log(1 + hunks.length / count)));
        }
      };
      for (const [i, { check, test, text }] of seen.entries()) {
        const source = sources[i], own = places.indexOf(source?.path ?? `\n${check}`);
        if ((own < 0 ? FOCUSES - 1 : own) !== at) continue;
        add(3, `${text.slice(0, 1500)} ${test ?? ""}`);
        if (source) { add(2, source.own); add(0.7, source.shown); add(1.5, source.path); }
      }
      return { weights, path };
    });
  }
  private wordsIn(hunk: Hunk) {
    const had = this.read.get(hunk);
    if (had) return had;
    const text = hunk.text.slice(0, 20_000), words = { all: wordsOf(text), changed: wordsOf(text.split("\n").filter((line) => /^[+-]/.test(line)).join("\n")), path: wordsOf(hunk.path) };
    this.read.set(hunk, words);
    return words;
  }
  private wordsOfTitle(title: string): Set<string> {
    return this.titles.get(title) ?? this.titles.set(title, wordsOf(title)).get(title)!;
  }
  /** `about`: the title of the hunk's change. Without a focus: for the failure that it fits best. */
  score(hunk: Hunk, about: string, focus?: Focus): number {
    if (!focus) return this.focuses.reduce((best, one) => Math.max(best, this.score(hunk, about, one)), 0);
    if (LOCK.test(hunk.path)) return 0;
    const { all, changed, path } = this.wordsIn(hunk), sum = (words: Iterable<string>) => { let of = 0; for (const word of words) of += focus.weights.get(word) ?? 0; return of; };
    const words = (sum(changed) + 0.3 * sum(all) + 0.5 * sum(path)) / Math.sqrt(1 + Math.min(20_000, hunk.text.length) / 1500) + 0.5 * sum(this.wordsOfTitle(about));
    if (hunk.path === focus.path) return words + NEAR;
    // A new test shows what a change is for, and the product's code how it breaks another test.
    return (words + (focus.path !== null && posix.dirname(hunk.path) === posix.dirname(focus.path) ? 12 : 0)) * (isNewTest(hunk) ? 0.4 : 1);
  }
  top({ hunks, title, subject }: Titled): number {
    return (hunks ?? []).reduce((best, hunk) => Math.max(best, this.score(hunk, title ?? subject)), 0);
  }
  /** Characters of a hunk that are shown at most. */
  most({ path }: Hunk): number {
    return this.near.has(path) ? OF_NEAR : OF_HUNK;
  }
  /** Of a long hunk the part with most of the failures' words, after its first line. */
  excerpt(hunk: Hunk): string {
    const max = this.most(hunk), [head = "", ...lines] = hunk.text.split("\n").map((line) => line.slice(0, max));
    if (hunk.text.length <= max) return quoted(hunk.text);
    const weights = lines.map((line) => { let best = 0; for (const { weights } of this.focuses) { let own = 0; for (const word of wordsOf(line.slice(0, 1000))) own += weights.get(word) ?? 0; best = Math.max(best, own); } return /^[+-]/.test(line) ? best : 0.3 * best; });
    let from = 0, size = head.length, sum = 0, best = { sum: -1, from: 0, to: 0 };
    for (const [to, line] of lines.entries()) {
      size += line.length + 1;
      sum += weights[to]!;
      while (size > max && from < to) { size -= lines[from]!.length + 1; sum -= weights[from++]!; }
      if (sum > best.sum) best = { sum, from, to: to + 1 };
    }
    // The part may end where its last word is, and has room for what follows.
    let { to } = best, room = max - head.length - lines.slice(best.from, to).reduce((all, line) => all + line.length + 1, 0);
    while (to < lines.length && lines[to]!.length + 1 <= room) room -= lines[to++]!.length + 1;
    const left = (count: number) => (count > 0 ? [`[${count} lines of this hunk are not shown]`] : []);
    return [quoted(head), ...left(best.from), quoted(lines.slice(best.from, to).join("\n")), ...left(lines.length - to)].join("\n");
  }
}

/** Rounds in which a change gets room for more than its best hunk, and characters of all its hunks then. */
const FULL_ROUNDS = 2, OF_TURN = 6000;
/** Hunks that each failure is offered, the best first: more than ever fit. */
const OFFERED = 10_000;
/**
 * Of each change the hunks that fit into `room`. The failures take turns: each brings the change that fits it best and has not had a turn,
 * so that a car with many failures shows the cause of each. Of a change that adds a test the product's code comes first, unless that test
 * is the one that failed, and then both. What is left goes by the best score.
 */
function select(changes: readonly Titled[], rank: Rank, room: number, each: number): string[] {
  const took = changes.map(() => new Set<number>()), used = changes.map(() => 0), had = new Set<number>();
  type One = { group: number; i: number; score: number; size: number; isTest: boolean };
  const all = changes.flatMap(({ hunks }, group) => (hunks ?? []).flatMap((hunk, i) => (LOCK.test(hunk.path) ? [] : [{ hunk, group, i, isTest: isNewTest(hunk), size: Math.min(hunk.text.length, rank.most(hunk)) + hunk.path.length }])));
  const by = (focus?: Focus): One[] => all.map(({ hunk, ...one }) => ({ ...one, score: rank.score(hunk, changes[one.group]!.title ?? changes[one.group]!.subject, focus) })).toSorted((a, b) => b.score - a.score);
  const take = ({ group, i, size }: One): boolean => {
    if (took[group]!.has(i) || size > room || used[group]! + size > each) return false;
    took[group]!.add(i);
    used[group]! += size;
    room -= size;
    return true;
  };
  const turns = rank.focuses.map((focus) => ({ order: by(focus).slice(0, OFFERED), at: 0 }));
  for (let round = 0, isOver = false; !isOver; round++) {
    isOver = true;
    for (const turn of turns) {
      let isTaken = false;
      for (; !isTaken && turn.at < turn.order.length; turn.at++) {
        const best = turn.order[turn.at]!;
        if (had.has(best.group)) continue;
        const code = best.isTest ? turn.order.find(({ group, isTest, score }, at) => at >= turn.at && group === best.group && !isTest && score > 0) : undefined;
        isTaken = (code !== undefined && take(code)) || take(best);
        if (!isTaken) continue;
        had.add(best.group);
        if (best.score >= NEAR) take(best);
        if (round < FULL_ROUNDS) for (const one of turn.order.slice(turn.at)) if (one.group === best.group && one.score >= Math.min(best.score, NEAR) / 2 && used[one.group]! + one.size <= OF_TURN) take(one);
      }
      if (isTaken) isOver = false;
    }
  }
  for (const one of by()) take(one);
  return changes.map(({ hunks, partly }, group) => {
    if (!hunks) return partly ? "(its diff is too long to read)" : "(diff not available)";
    let last = "";
    const lines = hunks.flatMap((hunk, i) => { if (!took[group]!.has(i)) return []; const head = hunk.path === last ? [] : [`--- ${pathOf(hunk.path)}`]; last = hunk.path; return [...head, rank.excerpt(hunk)]; });
    const rest = hunks.filter(({ path }, i) => !took[group]!.has(i) && !LOCK.test(path)).length;
    return [...(partly ? ["[its diff is too long: only what it changes in the files that failed and in manifests was read]"] : []), ...lines, ...(rest ? [`[${rest} more hunks of this diff are not shown]`] : [])].join("\n");
  });
}

/** The files of a commit, those that failed first, as far as there is room; none that failed is left out. */
function filesOf({ files }: Change, near: ReadonlySet<string>, room: number): string {
  const all = [...files.filter(({ path }) => near.has(path)), ...files.filter(({ path }) => !near.has(path))], shown: string[] = [];
  for (const { path, added, deleted } of all) {
    if (room <= 0 && !near.has(path)) break;
    shown.push(`${pathOf(path)} (+${added} -${deleted})`);
    room -= shown.at(-1)!.length + 2;
  }
  return `files: ${shown.join(", ") || "none"}${all.length > shown.length ? ` and ${all.length - shown.length} more` : ""}`;
}

/** The pull request that a commit's title says it merged. */
export const mergedBy = (subject: string): number | null => Number((/^Merge pull request #(\d{1,9})\b/.exec(subject) ?? /\(#(\d{1,9})\)$/.exec(subject))?.[1] ?? 0) || null;

/**
 * The information of an ask, without the failures themselves, which the prompt lists; the commits that it shows, and the pull requests that
 * have landed among those.
 */
export function layout(facts: Facts, rank: Rank): { information: string; commits: string[]; landed: number[] } {
  const near = new Set(facts.sources.flatMap((source) => (source ? [source.path] : []))), commits = new Set<string>(), landed = new Set<number>();
  /** No commit is named without it: the answer may name those that it was given. */
  const show = (sha: string) => { commits.add(sha); return short(sha); };
  const moved = ({ slug, from, to }: Move): string => `dependency: ${slug} ${show(from)} -> ${show(to)}`;
  /** Of this repository, and not merged by the train. */
  const showOwn = ({ sha, subject }: Change) => { const number = mergedBy(subject); if (number) landed.add(number); return show(sha); };

  const top = facts.cars.length;
  const head = [
    `Lines that begin with a space, and texts in quotes, are what people or programs wrote: logs, code, titles, descriptions and diffs. The other lines are AutoCraft's.`,
    `Repository ${facts.repo}. Car ${top} failed; its commit is ${show(facts.sha)}. The default branch's commit under the train is ${show(facts.on)}: ${facts.base}.`,
    ...facts.cars.map((car, i) => `Car ${i + 1}${i + 1 === top ? " (failed)" : " (below, contained in the one that failed)"}, commit ${show(car.sha)}: pull requests ${car.prs.map((pr) => `#${pr}`).join(", ") || "none"}; ${car.state}.`),
  ].join("\n");

  const failures = ["===== WHERE THE FAILURES SHOWED =====", ...facts.failures.map(({ id }, i) => {
    const { jobs } = facts.seen[i]!;
    return `[${id}] in ${jobs.slice(0, 12).map(nameOf).join("; ")}${jobs.length > 12 ? ` and ${jobs.length - 12} more` : ""}`;
  }), ...(facts.more.length ? [`${facts.more.length} more failures are not asked about: ${facts.more.slice(0, 30).map(nameOf).join(", ")}${facts.more.length > 30 ? ` and ${facts.more.length - 30} more` : ""}`] : [])].join("\n");

  let room = SOURCES;
  const shownAt = new Map<string, string>();
  const code = ["===== CODE THAT FAILED, at the failed commit, with line numbers =====", ...facts.sources.map((source, i) => {
    const { id } = facts.failures[i]!;
    if (!source) return `[${id}] source not found${facts.searched ? "" : ": the search for its name gave no answer"}`;
    if (source.missing) return `[${id}] ${pathOf(source.path)}: its source is not available (${said(source.missing, 300)})`;
    const same = shownAt.get(source.shown);
    if (same) return `[${id}] see ${same}`;
    // When there is no room for the helpers, the test alone.
    const text = source.shown.length <= room ? source.shown : source.own.slice(0, Math.max(0, room));
    if (!text) return `[${id}] ${pathOf(source.path)} (no room for its source)`;
    shownAt.set(source.shown, id);
    room -= text.length;
    return `[${id}] ${pathOf(source.path)}\n${quoted(text)}${text === source.shown ? "" : `\n[no room for the rest of this source]`}`;
  })].join("\n\n");

  const inTrain = new Map(facts.changes.map(({ sha, car }) => [sha, car]));
  const last = ["===== LAST CHANGES TO THE FILES THAT FAILED, newest first =====", ...facts.last.map(({ path, changes }) => [pathOf(path), ...changes.map((one) => `- ${showOwn(one)} ${one.at} by ${said(one.author)}: ${said(one.subject)} ${titleOf(one)}[${inTrain.has(one.sha) ? `car ${inTrain.get(one.sha)}` : "default branch"}]`)].join("\n")), ...(facts.unlisted ? [`[${facts.unlisted} more files that failed are not listed]`] : [])].join("\n");

  const mainHunks = facts.main && select(facts.main, rank, MAIN, OF_RELATED);
  const main = ["===== WHAT THE DEFAULT BRANCH CHANGED IN THESE FILES since the oldest pull request of the train left it =====", ...(!facts.main ? ["not available"] : facts.main.length ? facts.main.map((one, i) => `${showOwn(one)} ${one.at}: ${said(one.subject)} ${titleOf(one)}\n${mainHunks![i]}`) : ["nothing"]), ...(facts.mainCut ? ["[older ones are not shown]"] : [])].join("\n\n");

  // A lockfile names a dependency's commit once for each package that comes from it.
  const lock = (facts.net?.lock ?? []).flatMap(({ text }) => {
    const lines = text.split("\n").filter((line) => /^(?:[+-]| name = )/.test(line) && !facts.moves.some(({ from, to }) => line.includes(from) || line.includes(to)));
    return lines.some((line) => line[0] !== " ") ? lines : [];
  }).join("\n");
  const upstream = ["===== DEPENDENCIES that move between the default branch's commit and the failed one =====",
    ...(facts.net ? [] : ["The diff of the manifests is too long to read: which dependencies move is not available."]),
    ...(facts.net && !facts.net.lock ? ["The diff of the lockfiles is too long to read: only what moves in the manifests is here."] : []),
    ...(lock ? [`what else changes in the lockfiles:\n${quoted(cut(lock, 4000, "list"))}`] : []),
    ...(facts.moves.length ? facts.moves.map((move) => {
      const title = `${move.slug}: ${show(move.from)} -> ${show(move.to)}`;
      if ("missing" in move) return `${title}\nits commits: not available (${said(move.missing, 300)})`;
      const hunks = select(move.changes, rank, Math.floor(UPSTREAM / facts.moves.length), OF_UPSTREAM);
      let titles = Math.floor(UPSTREAM_TITLES / facts.moves.length), unnamed = 0;
      const rows = move.changes.toReversed().flatMap((one, back) => {
        const i = move.changes.length - 1 - back, isClose = /^--- /m.test(hunks[i]!) || move.messages.has(one.sha);
        if (titles <= 0 && !isClose) { unnamed++; return []; }
        const row = `- ${show(one.sha)} ${said(one.subject, 120)} ${titleOf(one)}`;
        titles -= row.length;
        return [isClose ? `${row}\nmessages:\n${quoted(cut(described(move.messages.get(one.sha) ?? one.body), 900, "text"))}\n${filesOf(one, near, 600)}\n${hunks[i]}` : one.partly ? `${row}[its diff is too long to read whole]` : row];
      });
      return `${title}\n${move.all > move.changes.length ? `the last ${move.changes.length} of the ${move.all}` : `the ${move.changes.length}`} changes between the two, newest first${move.lost ? `; ${move.lost} commits of the old version are not in the new one` : ""}; with a diff where it may touch the failures\n${rows.join("\n")}${unnamed ? `\n[${unnamed} older ones are not shown]` : ""}`;
    }) : facts.net?.lock ? ["No git dependency moves."] : [])].join("\n\n");

  const relatedHunks = select(facts.related.map((pr) => ({ ...pr, subject: "" })), rank, RELATED, OF_RELATED);
  const related = ["===== OPEN PULL REQUESTS THAT ARE NOT IN THE CAR, and change a file that failed or belong to one of the changes in a dependency =====", ...(facts.related.length ? facts.related.map((pr, i) => [
    `#${pr.number} ${said(pr.title)} by ${said(pr.author)}: open, ${pr.approved ? "approved for merge" : "not approved for merge"}${pr.inLine ? ", waiting in the merge train" : ""}; it ${pr.why.join(", and ")}`,
    ...pr.moves.map(moved), ...(pr.body ? [`description:\n${quoted(cut(described(pr.body), DESCRIPTION, "text"))}`] : []), relatedHunks[i]!,
  ].join("\n")) : ["none"]), ...(facts.hidden ? [`[${facts.hidden} more that may belong here are not shown]`] : [])].join("\n\n");

  const changes = facts.changes.map((one) => ({ ...one, title: one.pr?.title ?? one.title }));
  const scores = changes.map((one) => rank.top(one)), order = facts.changes.map((_, i) => i).toSorted((a, b) => scores[b]! - scores[a]!), leaders = new Set(order.slice(0, LEADERS));
  const resolutions = new Map<number, string>();
  let left = RESOLUTIONS;
  for (const i of order) {
    const { resolution } = facts.changes[i]!, all = (resolution ?? []).filter(({ path }) => !LOCK.test(path));
    if (resolution === null) resolutions.set(i, "whether this merge had conflicts is not available: how it differs from an automatic merge is too long to read");
    if (!all.length) continue;
    const text = left > 0 ? quoted(cut(all.map(({ path, text }) => `--- ${path}\n${text}`).join("\n"), Math.min(left, 1500), "text")) : "";
    left -= text.length;
    resolutions.set(i, `this merge had conflicts or was changed by hand${text ? `; against an automatic merge:\n${text}` : ` in ${[...new Set(all.map(({ path }) => pathOf(path)))].slice(0, 5).join(", ")}`}`);
  }
  const perCommit = Math.min(3000, Math.max(150, Math.floor(FILES / Math.max(1, facts.changes.length))));
  const heads = facts.changes.map((one, i) => [
    `--- car ${one.car}, commit ${show(one.sha)}: ${one.pr ? `merge of pull request #${one.pr.number} by ${said(one.pr.author)}: ${said(one.pr.title)}`
      : one.parents.length > 1 ? `made by the train, merges commit ${show(one.parents[1]!)} of the default branch: ${said(one.subject)}` : `made by the train: ${said(one.subject)}`}`,
    filesOf(one, near, perCommit), ...one.moves.map(moved),
    ...(one.brought === null ? ["what it brings is not listed"] : one.brought?.length ? [`it brings:\n${one.brought.map((each) => `- ${showOwn(each)} ${said(each.subject, 120)} ${titleOf(each)}`).join("\n")}${one.isBroughtCut ? "\n[older ones are not shown]" : ""}`] : []),
    ...(resolutions.has(i) ? [resolutions.get(i)!] : []),
    ...(one.pr?.body && leaders.has(i) ? [`description:\n${quoted(cut(described(one.pr.body), DESCRIPTION, "text"))}`] : []),
  ].join("\n"));
  const title = `===== COMMITS OF THE TRAIN, in order, the lowest car first =====${facts.resolved ? "" : "\nWhich merges had conflicts: not available."}${facts.contained.length ? `\nTheir commits came with those of others: ${facts.contained.map((pr) => `#${pr}`).join(", ")}.` : ""}`;
  const others = carReadFailures({ ref: "", repo: "", sha: "", failures: facts.failures, members: [], related: [], commits: [], information: "" }).length + [head, failures, code, last, main, upstream, related, title, ...heads].reduce((sum, part) => sum + part.length + 2, 0);
  const diffs = select(changes, rank, Math.min(DIFFS[1], Math.max(DIFFS[0], TOTAL - others)), OF_CAR);
  const train = [title, ...heads.map((one, i) => (diffs[i] ? `${one}\n${diffs[i]}` : one))].join("\n\n");
  return { information: [head, failures, code, last, train, upstream, main, related].join("\n\n"), commits: [...commits], landed: [...landed] };
}

/** GitHub's own merge commits name the pull request only by its number, or in their text. */
function titleOf({ subject, body, title }: Change): string {
  const own = title ?? (/^Merge pull request #\d+/.test(subject) ? body.split("\n")[0]! : "");
  return own && !/^[\w-]+-by: /i.test(own) ? `${said(own, 120)} ` : "";
}
