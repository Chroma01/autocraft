// What one model call gets to say why a car failed: every failure with its code, every commit of the train, what a moved dependency brings,
// and what the default branch and the open pull requests have to do with it. This file reads it (GitHub's logs, git, at most four waves of
// rows, two more for a car that is gone, and those of AutoCraft's own CI log); car-read-text.ts puts it into the budget. The commits of the car must be here. Any other answer
// that is missing leaves its part "not available". What it reads is as long as others made it, so every process and every part has a limit,
// and the text says what was left out because of one.
import { dirname } from "node:path";
import { limiter, mapLimit } from "../async-seq.ts";
import { loadItemRows } from "../data/item/index.ts";
import { listMentioning, loadItems, loadRepos, openPrsChanging, refKey } from "../data/mirror/index.ts";
import { loadCar } from "../data/train/index.ts";
import { consumerVisible } from "../deps/consumers.ts";
import { mergeApproved } from "../item/contract.ts";
import { checkFamily } from "../mainci/no-new.ts";
import type { Exec } from "../github/exec.ts";
import { nextTurn, pacer } from "../loop-sections.ts";
import { BatchGit } from "../merge/batch-git.ts";
import type { CarReadAsk, CarReadFailure } from "../merge/train/car-read-ask.ts";
import { keyOf, slugOf } from "../owners.ts";
import type { Reach } from "./ask.ts";
import { finished, isOnOwnMachine } from "./attempts.ts";
import { cleanName, failuresOf, onlyRepeats, type FailedJob, type Seen } from "./car-read-failures.ts";
import { changesOf, DEPENDENCIES, diffOf, keepHunks, literal, LOCK, movesIn, readHunks, resolutionsIn, roomOf, sourcesOf, type Change, type Hunk, type Move, type Room } from "./car-read-git.ts";
import { layout, mergedBy, Rank, said, type Facts, type Item, type Related, type TrainChange, type Upstream } from "./car-read-text.ts";
import { baseTrees } from "./view.ts";
import { chainOf } from "./chain.ts";
import { readAttempts } from "./checks-read.ts";
import { known, TrainGit, unknown } from "./git.ts";
import type { Rows } from "./io.ts";
import { failedSteps, failureOf } from "./logs.ts";
import type { Answer, Attempt, Car, Tip } from "./types.ts";

/** Logs that are read: of each check that stands failed the last two attempts, of so many checks. AutoCraft's own CI keeps its logs in rows, so of those one. */
const CHECKS = 24, ATTEMPTS = 2;
/** Characters that are kept of the end of one log, and of all of them. */
const LOG_CHARS = 8_000_000, LOGS = 32_000_000;
/** Moved dependencies whose commits are read, commits of each, and those whose messages are searched for what belongs to them. */
const UPSTREAMS = 4, UPSTREAM_COMMITS = 400, UPSTREAM_CLOSE = 6;
/** Files that failed whose history is read, and commits of each. */
const FILES = 12, LAST = 6, MAIN = 30;
/** Merges of the default branch into the train whose commits are listed, and commits of each. */
const SYNCS = 3, SYNC_COMMITS = 60;
/** Open pull requests outside the car that are compared, and shown. */
const CANDIDATES = 24, SHOWN = 8;
const REFS = 20;
/** Bytes of whole diffs: of the train with what the default branch brings, of the dependencies, and of the pull requests outside the car. */
const TRAIN_DIFFS = 24 * 1024 * 1024, UPSTREAM_DIFFS = 16 * 1024 * 1024, RELATED_DIFFS = 12 * 1024 * 1024;
/** Hunks that are compared with the failures: of the commits, and of the pull requests outside the car. */
const RANKED = 12_000, RELATED_RANKED = 3000;

/** Processes that the reads of all cars run at once in this process of the service, and bytes that one of them may write. */
const PROCESSES = 4, MAX_OUT = 64 * 1024 * 1024;
const slots = limiter(PROCESSES), turns = limiter(1), results = limiter(1);
/**
 * GitHub and git for the read of a car or of the line: every process that it starts goes through here. Each gives its result in a turn of the event loop of
 * its own, since to take a long one apart is a long piece of work.
 */
export function bounded(reach: Reach): Reach {
  const { git } = reach, exec: Exec = async (cmd, args, opts) => {
    const result = await slots(() => reach.exec(cmd, args, { ...opts, maxOut: opts?.maxOut ?? MAX_OUT }));
    await results(nextTurn);
    return result;
  };
  return { ...reach, exec, git: new TrainGit(new BatchGit(exec, dirname(git.git.dir), git.repo), git.repo, git.who, git.command) };
}

type Mark = Pick<Attempt, "startedAt" | "endedAt" | "state">;
const isRed = (attempt: Mark | undefined) => attempt?.state === "failed" || attempt?.state === "timed out";
/** The last attempt that says something: one that was cancelled or skipped does not. */
const standing = <T extends Mark>(attempts: readonly T[]) => attempts.findLast((one) => isRed(one) || one.state === "success");
const logged = (tip: Tip | undefined) => (tip?.checks.is === "known" ? tip.checks.value : []);

/** The failed attempts of the checks that this commit must pass and that stand failed, with their logs. `unread`: the checks that are too many. Without GitHub's answer they are as last stored. */
async function failedJobs(reach: Reach, rows: Rows, sha: string): Promise<Answer<{ jobs: FailedJob[]; unread: string[] }>> {
  const stored = logged(rows.tips.find((tip) => tip.sha === sha)), now = await readAttempts(reach, sha, stored);
  if (now.is !== "known" && !stored.length) return now;
  const read = now.is === "known" ? now.value : [], isRead = (name: string, app: string) => read.some((check) => check.name === name && check.app === app);
  const all = [...read, ...stored.filter(({ name, app }) => !isRead(name, app)).map(({ name, app, attempts }) => ({ name, app, attempts: attempts.map((attempt) => ({ attempt, run: null })) }))];
  const wanted = rows.train.expected.map(({ name }) => name);
  const found = all.filter(({ name, attempts }) => {
    const own = attempts.map(({ attempt }) => attempt);
    return isRed(standing(own)) && (!wanted.length || wanted.some((one) => one === name || isOnOwnMachine(name, own, one)));
  }), red = found.slice(0, CHECKS);
  const last = red.flatMap(({ name, app, attempts }) => attempts.filter(({ attempt }) => isRed(attempt)).slice(app === "github-actions" ? -ATTEMPTS : -1).map((one) => ({ name, app, ...one })));
  const cap = Math.min(LOG_CHARS, Math.floor(LOGS / Math.max(1, last.length)));
  const jobs = await mapLimit(last, PROCESSES, async ({ name, app, attempt, run }) => {
    const before = stored.find((check) => check.name === name && check.app === app)?.attempts.find((one) => one.startedAt === attempt.startedAt && one.endedAt === attempt.endedAt)?.failure;
    const log = run ? await failedSteps(reach, sha, run, cap) : unknown(now.is === "known" ? "GitHub has no log of it" : now.is === "refused" ? now.reason : now.why);
    const text = log.is === "known" ? log.value.steps.map(({ tail }) => tail).join("\n") : "", isCut = (log.is === "known" && log.value.cut) || text.length > cap;
    // The train has read the whole log before.
    let failure = before?.is === "known" ? before.value : null;
    if (!failure && log.is === "known" && attempt.state === "failed") {
      await results(nextTurn);
      failure = failureOf(name, log.value);
    }
    // A credential may be cut in the first line of an end.
    const job: FailedJob = { check: name, attempt: attempt.n, state: attempt.state, startedAt: attempt.startedAt, endedAt: attempt.endedAt, names: failure?.tests ?? [], log: log.is === "known" ? isCut ? { text: text.slice(-cap).replace(/^[^\n]*\n/, ""), cut: true } : { text } : { missing: log.is === "refused" ? log.reason : log.why } };
    return { job, isSummary: !!failure?.repeats?.length };
  });
  // A job that only says how others ended is no failure of its own.
  const every = jobs.map(({ job }) => job), own: typeof jobs = [];
  for (const one of jobs) {
    if (!one.isSummary && !onlyRepeats(one.job, every)) own.push(one);
    await nextTurn();
  }
  return known({ jobs: (own.length ? own : jobs).map(({ job }) => job), unread: found.slice(CHECKS).map(({ name }) => name) });
}

/** Whether the CI of these commits shows the failure too. Null: it did not get as far, or is not known. */
function failsIn(tips: readonly Tip[], { test, checks }: Seen): boolean | null {
  const all = tips.flatMap(logged), families = new Set(checks.map(checkFamily));
  const said = (attempt: Attempt | undefined) => (attempt?.failure?.is === "known" ? attempt.failure.value : null);
  if (test !== null && all.some(({ attempts }) => attempts.some((attempt) => said(attempt)?.tests.includes(test)))) return true;
  // Any part of a job that is split may be the one with this test.
  const same = all.filter(({ name }) => families.has(checkFamily(name)));
  return same.length && same.every(({ attempts }) => { const last = standing(attempts); return last?.state === "success" || (test !== null && said(last)?.complete); }) ? false : null;
}

function stateOf(tips: readonly Tip[], rows: Rows): string {
  const checks = tips.flatMap(logged), of = checks.filter(({ name }) => !rows.train.expected.length || rows.train.expected.some((one) => one.name === name));
  if (!of.length) return "its CI is not known";
  const failed = [...new Set(of.filter(({ attempts }) => isRed(standing(attempts))).map(({ name }) => name))], open = of.filter(({ attempts }) => !attempts.some(finished)).length;
  return failed.length ? `failed checks: ${failed.slice(0, 8).map((one) => said(cleanName(one))).join("; ")}${failed.length > 8 ? ` and ${failed.length - 8} more` : ""}` : open ? `no check has failed, and ${open} have not ended` : "all its checks passed";
}

const allHunks = (changes: readonly Pick<Change, "hunks">[]): Hunk[] => changes.flatMap(({ hunks }) => hunks ?? []);
/** Null: git or GitHub gave no answer. */
const orNull = <T>(work: Promise<T>): Promise<T | null> => work.catch(() => null);

/** The commits between the two versions of a dependency, from the clone that the train's repins use too. */
async function upstreamOf(reach: Reach, move: Move, key: string, room: Room, near: ReadonlySet<string>): Promise<Upstream> {
  try {
    const git = new BatchGit(reach.exec, dirname(reach.git.git.dir), key), train = new TrainGit(git, key, reach.git.who, reach.git.command);
    for (const answer of (await train.have([move.from, move.to])).values()) if (answer.is !== "known") return { ...move, missing: answer.is === "refused" ? answer.reason : answer.why };
    const changes = await changesOf(git, ["--reverse", "-n", String(UPSTREAM_COMMITS), `${move.from}..${move.to}`]);
    await readHunks(git, changes, room, near);
    return { ...move, changes, all: Number(await git.must(["rev-list", "--count", "--first-parent", `${move.from}..${move.to}`])), lost: Number(await git.must(["rev-list", "--count", `${move.to}..${move.from}`])), messages: new Map() };
  } catch (error) {
    return { ...move, missing: String((error as Error).message).slice(0, 200) };
  }
}
/** Reads what the commits and the pull requests behind the changes closest to the failures say. */
async function readMessages(reach: Reach, upstream: Upstream, key: string | null, rank: Rank, items: ReadonlyMap<string, { body: string | null }>): Promise<void> {
  if ("missing" in upstream || !key) return;
  const git = new BatchGit(reach.exec, dirname(reach.git.git.dir), key);
  const close = upstream.changes.map((one) => ({ one, score: rank.top(one) })).filter(({ score }) => score > 0).toSorted((a, b) => b.score - a.score).slice(0, UPSTREAM_CLOSE);
  for (const { one } of close) {
    const said = await orNull(git.must(["log", "-n", "50", "--format=%B", ...(one.parents[0] ? [`${one.parents[0]}..${one.sha}`] : [one.sha])])) ?? one.body;
    upstream.messages.set(one.sha, `${items.get(refKey(key, mergedBy(one.subject) ?? 0))?.body ?? ""}\n${said}`.trim());
  }
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whether a text has this name of an item, which ends in its number, and not that of another repository's or a longer number. */
export function hasName(text: string, name: string): boolean {
  const all = text.toLowerCase(), own = name.toLowerCase();
  for (let at = all.indexOf(own); at >= 0; at = all.indexOf(own, at + 1)) if (!/\d/.test(all[at + own.length] ?? "") && !(own[0] === "#" && /[\w/.-]/.test(all[at - 1] ?? ""))) return true;
  return false;
}

/** Finds the items of a repository in the texts of others: by its name and their number, or by their address. */
export const fullNamesOf = (repo: string): RegExp => new RegExp(`(?:(?<![\\w/.-])${escaped(slugOf(repo))}#|github\\.com/${escaped(slugOf(repo))}/(?:issues|pull)/)(\\d{1,9})`, "gi");

type Belongs = { names: { text: string; why: string }[]; refs: number[] };
/** By what an open pull request shows that it belongs to one of the changes closest to the failures: their names, and the items of this repository that they name. */
function belongsTo(repo: string, upstreams: readonly Upstream[]): Belongs {
  const slug = slugOf(repo), own = fullNamesOf(repo);
  const names: Belongs["names"] = [], refs = new Set<number>();
  for (const upstream of upstreams) if (!("missing" in upstream)) for (const [sha, message] of upstream.messages) {
    const subject = upstream.changes.find((one) => one.sha === sha)!.subject, number = mergedBy(subject);
    if (number) for (const text of [`${upstream.slug}#${number}`, `${upstream.slug}/pull/${number}`]) names.push({ text, why: `names ${upstream.slug}#${number}` });
    for (const [, ref] of message.slice(0, 100_000).matchAll(own)) if (refs.size < REFS) refs.add(Number(ref));
  }
  for (const ref of refs) for (const text of [`#${ref}`, `${slug}#${ref}`, `${slug}/issues/${ref}`, `${slug}/pull/${ref}`]) names.push({ text, why: `names #${ref}, which a change in the dependency names too` });
  return { names, refs: [...refs] };
}

const itemOf = (row: { number: number; title: string | null; body: string | null; author: string | null }): Item => ({ number: Number(row.number), title: row.title ?? "", body: row.body ?? "", author: row.author ?? "?" });

/** One car at a time. Null: no car ever had this commit, or nothing failed on it. The rows of a step have the live cars; one that is gone has its own. */
export const carReadAsk = (reach: Reach, live: Rows, sha: string): Promise<Answer<CarReadAsk | null>> => turns(() => read(bounded(reach), live, sha));

async function read(reach: Reach, live: Rows, sha: string): Promise<Answer<CarReadAsk | null>> {
  try {
    const old = chainOf(live, sha) ? null : await loadCar(reach.db, live.repo, sha);
    const rows = old ? { ...live, cars: old.cars, tips: old.tips } : live, chain = chainOf(old ? { ...rows, entries: old.entries, culprits: [] } : rows, sha);
    if (!chain) return known(null);
    for (const answer of (await reach.git.have([sha, chain.on])).values()) if (answer.is !== "known") return unknown("the commits of the car are not here");
    const jobs = await failedJobs(reach, rows, sha);
    if (jobs.is !== "known") return jobs;
    return jobs.value.jobs.length ? known(await ask(reach, rows, sha, chain, jobs.value)) : known(null);
  } catch (error) {
    return unknown(error);
  }
}

async function ask(reach: Reach, rows: Rows, sha: string, { on, cars, entries }: { on: string; cars: Car[]; entries: Rows["entries"] }, { jobs, unread }: { jobs: readonly FailedJob[]; unread: readonly string[] }): Promise<CarReadAsk> {
  const { db } = reach, { repo } = rows, git = reach.git.git;
  const pace = pacer(), { seen, more } = await failuresOf(jobs, pace), { sources, searched } = await sourcesOf(git, sha, seen);
  const near = new Set(sources.flatMap((source) => (source ? [source.path] : [])));

  const commits = await changesOf(git, ["--reverse", `${on}..${sha}`]);
  const room = roomOf(TRAIN_DIFFS);
  await readHunks(git, commits, room, near);
  const entryOf = new Map(entries.map((entry) => [entry.sha, entry])), isOwn = (one: Change) => one.parents.length < 2 || entryOf.has(one.parents[1]!);
  const syncs = commits.filter((one) => !isOwn(one)).slice(0, SYNCS);
  const brought = new Map(await Promise.all(syncs.map(async (one) => [one.sha, await changesOf(git, ["-n", String(SYNC_COMMITS), `${one.parents[0]}..${one.parents[1]}`])] as const)));
  const resolutions = await resolutionsIn(git, commits.filter(({ parents }) => parents.length > 1).map((one) => one.sha), room);

  const pinned = [...new Set(commits.flatMap(({ files }) => files.map(({ path }) => path)))].filter((path) => DEPENDENCIES.test(path)).slice(0, 500);
  const net = pinned.length ? await diffOf(git, [on, sha], room, near, pinned) : { hunks: [] };
  // Only repositories of known owners are read, which a diff that names another cannot change.
  const moves = movesIn(net.hunks ?? []).map((move) => { const [owner, name] = move.slug.split("/") as [string, string], key = keyOf(owner, name); return { ...move, ...(key && { slug: slugOf(key) }), key }; });
  const paths = [...near].slice(0, FILES);
  const first = [...new Set(entries.map((entry) => entry.sha))].filter((one) => commits.some(({ parents }) => parents[1] === one));
  const [last, main] = await Promise.all([
    Promise.all(paths.map(async (path) => ({ path, changes: await changesOf(git, ["-n", String(LAST), sha, ...literal([path])]) }))),
    orNull((async () => {
      if (!first.length || !paths.length) return [];
      const oldest = (await git.must(["merge-base", "--octopus", on, ...first])).trim(), found = await changesOf(git, ["-n", String(MAIN), `${oldest}..${on}`, ...literal(paths)]);
      await readHunks(git, found, room, near, true);
      return found;
    })()),
  ]);

  const keys = [...new Set(moves.flatMap(({ key }) => key ?? []))];
  const [items, changing, repos] = await db.together(() => Promise.all([loadItems(db, entries.map(({ pr }) => ({ repo, number: pr })), "text"), openPrsChanging(db, repo, [...near]), loadRepos(db, { names: [repo, ...keys], all: true })]));
  const upstreamRoom = roomOf(UPSTREAM_DIFFS);
  let reads = 0;
  // What a private repository says goes into no answer about a public one.
  const upstreams = await Promise.all(moves.map(({ key, ...move }): Promise<Upstream> | Upstream =>
    !key ? { ...move, missing: "AutoCraft does not know this repository" } : !consumerVisible(repos.get(repo)?.visibility, repos.get(key)?.visibility) ? { ...move, missing: "it is private" }
      : reads++ >= UPSTREAMS ? { ...move, missing: "too many dependencies move" } : upstreamOf(reach, move, key, upstreamRoom, near)));
  const movesOf = new Map<string, Move[]>();
  for (const { sha: one, hunks } of commits) { movesOf.set(one, movesIn(hunks ?? [])); await pace(); }
  keepHunks([...commits, ...main ?? [], ...upstreams.flatMap((one) => ("missing" in one ? [] : one.changes))], near, RANKED);
  const rank = await Rank.of(seen, sources, near, [...allHunks(commits), ...upstreams.flatMap((one) => ("missing" in one ? [] : allHunks(one.changes)))], pace);
  const merged = [
    ...[...last.flatMap((one) => one.changes), ...main ?? [], ...[...brought.values()].flat()].map((one) => ({ repo, one })),
    ...upstreams.flatMap((upstream, i) => ("missing" in upstream ? [] : upstream.changes.map((one) => ({ repo: moves[i]!.key!, one })))),
  ].flatMap(({ repo, one }) => { const number = mergedBy(one.subject); return number ? [{ repo, number, one }] : []; });
  const behind = await loadItems(db, [...new Map(merged.map(({ repo, number }) => [refKey(repo, number), { repo, number }])).values()], "text");
  for (const { repo, number, one } of merged) one.title = behind.get(refKey(repo, number))?.title ?? undefined;
  await Promise.all(upstreams.map((upstream, i) => readMessages(reach, upstream, moves[i]!.key, rank, behind)));

  const members = new Set(entries.map(({ pr }) => pr));
  const { related, hidden } = await relatedTo(reach, rows, on, members, changing, belongsTo(repo, upstreams), rank, near);

  let car = 0;
  const changes: TrainChange[] = commits.map((one) => {
    const entry = one.parents.length > 1 ? entryOf.get(one.parents[1]!) : undefined, item = entry && items.get(refKey(repo, entry.pr)), at = car + 1;
    if (one.sha === cars[car]?.tip.sha) car++;
    return { ...one, car: Math.min(at, cars.length), pr: entry ? (item ? itemOf(item) : { number: entry.pr, title: "", body: "", author: "?" }) : null, moves: movesOf.get(one.sha)!, resolution: resolutions?.has(one.sha) ? resolutions.get(one.sha)! : [], ...(!isOwn(one) && { brought: brought.get(one.sha) ?? null, isBroughtCut: brought.get(one.sha)?.length === SYNC_COMMITS }) };
  });
  const base = rows.tips.filter(({ tree }) => baseTrees(cars).includes(tree)), below = cars.slice(0, -1).flatMap(({ tip }) => rows.tips.filter((one) => one.sha === tip.sha));
  const failures: CarReadFailure[] = seen.map((one, i) => ({ id: `F${i + 1}`, check: cleanName(one.check), test: one.test === null ? null : cleanName(one.test), text: one.text, onDefault: failsIn(base, one), below: failsIn(below, one) }));
  const facts: Facts = {
    repo: slugOf(repo), sha, on, base: stateOf(base, rows), failures, seen, more: [...more, ...unread], sources, searched, changes, last, unlisted: near.size - paths.length, main, mainCut: main?.length === MAIN, moves: upstreams, net: net.hunks && { lock: net.partly ? null : net.hunks.filter(({ path }) => LOCK.test(path)) }, related, hidden, resolved: resolutions !== null,
    cars: cars.map((one) => ({ sha: one.tip.sha, prs: one.members.flatMap((id) => entries.find((entry) => entry.id === id)?.pr ?? []), state: stateOf(rows.tips.filter((tip) => tip.sha === one.tip.sha), rows) })),
    contained: entries.filter((entry) => !first.includes(entry.sha)).map(({ pr }) => pr),
  };
  const numbers = [...members], { information, commits: shown, landed } = await layout(facts, rank);
  // What the model may write from then on is no text for the readers of a pull request (car-read-verdicts.ts). A repository whose visibility is not known counts as not public.
  const nonPublic = upstreams.some((upstream, i) => !("missing" in upstream) && repos.get(moves[i]!.key!)?.visibility?.toLowerCase() !== "public");
  return { ref: `${repo}#${numbers.join("+")}`, repo, sha, failures, members: numbers, related: [...new Set([...related.map(({ number }) => number), ...landed])].filter((number) => !members.has(number)), commits: shown, information, nonPublic };
}

/** The open pull requests outside the car that may have to do with it, closest first. */
async function relatedTo(reach: Reach, rows: Rows, on: string, members: ReadonlySet<number>, changing: ReadonlyMap<string, number[]>, { names, refs }: Belongs, rank: Rank, near: ReadonlySet<string>): Promise<{ related: Related[]; hidden: number }> {
  const { db, git } = reach, { repo } = rows, found = new Map<number, { score: number; why: Set<string> }>();
  const add = (number: number, score: number, why: string) => {
    if (members.has(number)) return;
    const one = found.get(number) ?? { score: 0, why: new Set() };
    found.set(number, one);
    if (!one.why.has(why)) one.score += score;
    one.why.add(why);
  };
  // A file that many of them change says little of each.
  for (const [path, numbers] of changing) for (const number of numbers) add(number, 30 / Math.sqrt(numbers.length), `changes ${said(path, 300)}`);
  // Nothing was closed since then, so only open items come.
  if (names.length) for (const item of await listMentioning(db, repo, names.map(({ text }) => text), { since: "9999" }))
    if (item.kind === "pr") for (const { text, why } of names) if (hasName(`${item.title}\n${item.body ?? ""}`, text)) add(item.number, 10, why);
  for (const ref of refs) add(ref, 10, "is named by a change in the dependency");
  if (!found.size) return { related: [], hidden: 0 };
  const some = [...found].toSorted((a, b) => b[1].score - a[1].score).slice(0, CANDIDATES).map(([number]) => ({ repo, number }));
  const [items, states] = await db.together(() => Promise.all([loadItems(db, some, "text"), loadItemRows(db, some)]));
  const open = [...items.values()].filter((item) => item.kind === "pr" && item.state === "OPEN" && item.head_oid);
  const have = open.length ? await git.have(open.map((item) => item.head_oid!)) : new Map<string, Answer<true>>();
  const inLine = new Set(rows.entries.filter(({ state }) => state === "waiting" || state === "riding").map(({ pr }) => pr));
  const room = roomOf(RELATED_DIFFS), scoreOf = (item: { number: number }) => found.get(Number(item.number))!.score;
  // The closest first, while there is room.
  const all: Related[] = await mapLimit(open.toSorted((a, b) => scoreOf(b) - scoreOf(a)), PROCESSES, async (item) => {
    const { hunks, partly } = (have.get(item.head_oid!)?.is === "known" ? await orNull(diffOf(git.git, [`${on}...${item.head_oid}`], room, near)) : null) ?? { hunks: null };
    const { why } = found.get(Number(item.number))!, row = states.get(refKey(repo, Number(item.number)));
    return { ...itemOf(item), approved: inLine.has(Number(item.number)) || (!!row && mergeApproved(row)), inLine: inLine.has(Number(item.number)), why: [...why], moves: movesIn(hunks ?? []), hunks, ...(partly && { partly }) };
  });
  keepHunks(all, near, RELATED_RANKED);
  await rank.weigh(allHunks(all));
  const scored = all.map((pr) => ({ pr, score: scoreOf(pr) + rank.top({ ...pr, subject: "" }) }));
  return { related: scored.toSorted((a, b) => b.score - a.score).slice(0, SHOWN).map(({ pr }) => pr), hidden: Math.max(0, all.length - SHOWN) + Math.max(0, found.size - CANDIDATES) };
}
