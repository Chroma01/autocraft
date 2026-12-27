// Which PRs of a repo need a newer commit of a tracked dependency than the default branch has, and what those commits are.
import { dirname } from "node:path";
import type { RepoDep } from "../data/deps/index.ts";
import { listMentioning, loadItems, refKey } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import { pinCommit } from "../deps/on-default.ts";
import type { DepPin } from "../deps/reader.ts";
import { BatchGit } from "../merge/batch-git.ts";
import { slugOf } from "../owners.ts";
import type { Reach } from "./ask.ts";
import { fullNamesOf, hasName } from "./car-read-info.ts";
import { mergedBy } from "./car-read-text.ts";
import { TrainGit } from "./git.ts";

/** Dependencies whose history is read, commits of each, and different commits of each that PRs need. */
const UPSTREAMS = 4, COMMITS = 2000, PINS = 100;
/** Commits of the default branch of each dependency that are described, and texts that open PRs are searched for. */
const SHOWN = 120, TEXTS = 200;

/** A commit of the dependency's own line, oldest first. `prs`: those that need it and nothing newer. `names`: the PRs and issues of the repo that it names. */
export type PinCommit = { sha: string; at: string; title: string; number: number | null; prs: number[]; names: number[] };
/** `apart`: PRs whose commit lacks what the default branch has. `unread`: those whose commit is gone. `cut`: commits left out before those shown. */
export type PinMove = { slug: string; from: string } & ({ missing: string } | { commits: PinCommit[]; cut: number; apart: number[]; unread: number[] });
/** An open PR of the repo that names a commit's PR, or an issue or PR that the commit names. */
export type Naming = { number: number; title: string; author: string; why: string[] };
export type Pins = { moves: PinMove[]; more: string[]; naming: Naming[] };

type Commit = { sha: string; parents: string[]; at: string; subject: string; body: string };

/** What each commit that somebody needs adds to `from`: the line of the newest, and for each of the others the first commit of that line that has it. */
export function lineUp(commits: readonly Commit[], from: string, pins: readonly { sha: string; onDefault: boolean }[]): { line: Commit[]; of: Map<string, string>; apart: Set<string> } {
  const byId = new Map(commits.map((one) => [one.sha, one])), after = new Set<string>();
  // Git lists the newest first, so every parent comes before its children here.
  for (const one of commits.toReversed()) if (one.parents.some((sha) => sha === from || after.has(sha))) after.add(one.sha);
  const wanted = new Map(pins.filter(({ sha }) => byId.has(sha)).map((one) => [one.sha, one])), newest = commits.filter(({ sha }) => wanted.has(sha) && after.has(sha));
  const line: Commit[] = [];
  for (let at: Commit | undefined = newest.find(({ sha }) => wanted.get(sha)!.onDefault) ?? newest[0]; at; at = byId.get(at.parents[0] ?? "")) line.unshift(at);
  const within = new Map<string, string>();
  for (const { sha } of line) for (const todo = [sha]; todo.length;) {
    const one = todo.pop()!;
    if (within.has(one) || !byId.has(one)) continue;
    within.set(one, sha);
    todo.push(...byId.get(one)!.parents);
  }
  const all = [...wanted.keys()];
  return { line, of: new Map(all.flatMap((sha) => { const first = after.has(sha) ? within.get(sha) : undefined; return first ? [[sha, first] as const] : []; })), apart: new Set(all.filter((sha) => !after.has(sha) || !within.has(sha))) };
}

async function historyOf(reach: Reach, key: string, from: string, shas: readonly string[]): Promise<{ commits: Commit[]; unread: Set<string> } | string> {
  const git = new BatchGit(reach.exec, dirname(reach.git.git.dir), key), have = await new TrainGit(git, key, reach.git.who, reach.git.command).have([from, ...shas]);
  const base = have.get(from);
  if (base?.is !== "known") return base?.is === "refused" ? base.reason : base?.why ?? "its history could not be read";
  const there = shas.filter((sha) => have.get(sha)?.is === "known");
  if (!there.length) return { commits: [], unread: new Set(shas) };
  const words = (await git.must(["log", "-z", "--topo-order", "-n", String(COMMITS), "--format=%H%x00%P%x00%cs%x00%s%x00%b", ...there, `^${from}`])).split("\0"), commits: Commit[] = [];
  for (let i = 0; i + 4 < words.length; i += 5) commits.push({ sha: words[i]!.trim(), parents: words[i + 1]!.split(" ").filter(Boolean), at: words[i + 2]!, subject: words[i + 3]!, body: words[i + 4]!.trim() });
  return { commits, unread: new Set(shas.filter((sha) => !there.includes(sha))) };
}

/** `base`: what the default branch pins. `prs`: what the open PRs pin. `visible`: whether what a repository says may be shown here. 3 statements. */
export async function pinsAhead(reach: Reach, db: Db, repo: string, base: readonly RepoDep[], prs: ReadonlyMap<number, DepPin[]>, visible: (key: string) => boolean): Promise<Pins> {
  const named: { move: PinMove; key: string }[] = [], more: string[] = [], asks: { key: string; from: string; needs: Map<string, { onDefault: boolean; prs: number[] }> }[] = [];
  for (const { upstream: key, pins } of base) {
    const slug = slugOf(key).toLowerCase(), from = pins.map(pinCommit).find(Boolean), own = new Set(pins.map(pinCommit));
    if (!from) continue;
    const needs = new Map<string, { onDefault: boolean; prs: number[] }>();
    for (const [number, all] of prs) {
      const pin = all.find((one) => one.repo.toLowerCase() === slug && pinCommit(one) !== null && !own.has(pinCommit(one)));
      if (!pin) continue;
      const one = needs.get(pinCommit(pin)!) ?? { onDefault: false, prs: [] };
      needs.set(pinCommit(pin)!, { onDefault: one.onDefault || pin.onDefault?.on === true, prs: [...one.prs, number] });
    }
    if (needs.size) asks.push({ key, from, needs });
  }
  asks.sort((a, b) => b.needs.size - a.needs.size);
  for (const { key } of asks.slice(UPSTREAMS)) if (visible(key)) more.push(slugOf(key));
  const found = await Promise.all(asks.slice(0, UPSTREAMS).filter(({ key }) => visible(key)).map(async ({ key, from, needs }) => {
    const shas = [...needs].toSorted((a, b) => b[1].prs.length - a[1].prs.length).slice(0, PINS).map(([sha]) => sha);
    return { key, from, needs, read: await historyOf(reach, key, from, shas).catch((error: unknown) => String((error as Error).message).slice(0, 200)) };
  }));
  const merged: { repo: string; number: number }[] = [];
  const lines = found.map(({ key, from, needs, read }) => {
    if (typeof read === "string") return { key, from, missing: read };
    const { line, of, apart } = lineUp(read.commits, from, [...needs].map(([sha, { onDefault }]) => ({ sha, onDefault }))), prsAt = new Map<string, number[]>();
    for (const [sha, first] of of) prsAt.set(first, [...prsAt.get(first) ?? [], ...needs.get(sha)!.prs]);
    const prsOf = (shas: ReadonlySet<string>) => [...shas].flatMap((sha) => needs.get(sha)?.prs ?? []).toSorted((a, b) => a - b);
    // The last ones, and before them those that somebody needs.
    const shown = line.filter(({ sha }, i) => prsAt.has(sha) || i >= line.length - SHOWN);
    for (const { subject } of shown) { const number = mergedBy(subject); if (number) merged.push({ repo: key, number }); }
    return { key, from, shown, cut: line.length - shown.length, prsAt, apart: prsOf(apart), unread: prsOf(read.unread) };
  });
  const items = merged.length ? await loadItems(db, merged, "text") : new Map<string, { title: string | null; body: string | null }>(), own = fullNamesOf(repo);
  for (const one of lines) {
    const { key, from } = one, slug = slugOf(key);
    if (one.missing !== undefined) { named.push({ key, move: { slug, from, missing: one.missing } }); continue; }
    named.push({ key, move: { slug, from, cut: one.cut, apart: one.apart, unread: one.unread, commits: one.shown.map(({ sha, at, subject, body }) => {
      const number = mergedBy(subject), item = number ? items.get(refKey(key, number)) : undefined;
      const names = [...new Set([...`${subject}\n${body}\n${item?.body ?? ""}`.slice(0, 100_000).matchAll(own)].map(([, ref]) => Number(ref)))].slice(0, 10);
      return { sha, at, number, title: item?.title ?? (/^Merge pull request #/.test(subject) && body ? body.split("\n")[0]! : subject), prs: (one.prsAt.get(sha) ?? []).toSorted((a, b) => a - b), names };
    }) } });
  }
  return { moves: named.map(({ move }) => move), more, naming: await namingOf(db, repo, named.map(({ move }) => move)) };
}

async function namingOf(db: Db, repo: string, moves: readonly PinMove[]): Promise<Naming[]> {
  const slug = slugOf(repo), texts = new Map<string, string>(), refs = new Map<number, string>();
  for (const move of moves) if (!("missing" in move)) for (const { number, names } of move.commits.toReversed()) {
    if (number) for (const text of [`${move.slug}#${number}`, `${move.slug}/pull/${number}`]) texts.set(text, `names ${move.slug}#${number}`);
    for (const ref of names) {
      refs.set(ref, `is named by ${move.slug}${number ? `#${number}` : ""}`);
      for (const text of [`#${ref}`, `${slug}/issues/${ref}`, `${slug}/pull/${ref}`]) texts.set(text, `names #${ref}, which the dependency names too`);
    }
  }
  if (!texts.size) return [];
  const searched = [...texts].slice(0, TEXTS), all = searched.map(([text]) => text);
  const [found, named] = await db.together(() => Promise.all([listMentioning(db, repo, all, { since: "9999" }), loadItems(db, [...refs.keys()].map((number) => ({ repo, number })), "text")]));
  const open = new Map([...found, ...named.values()].filter(({ kind, state }) => kind === "pr" && state === "OPEN").map((item) => [Number(item.number), item]));
  return [...open].toSorted(([a], [b]) => a - b).flatMap(([number, item]) => {
    const said = `${item.title}\n${item.body ?? ""}`, why = [...new Set(searched.flatMap(([text, reason]) => (hasName(said, text) ? [reason] : [])))];
    if (refs.has(number)) why.push(refs.get(number)!);
    return why.length ? [{ number, title: item.title ?? "", author: item.author ?? "?", why: why.slice(0, 4) }] : [];
  });
}
