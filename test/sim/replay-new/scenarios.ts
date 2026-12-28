// The scenarios of the replay (replay.ts): how the model answers, what the data is, and what happens beside the train.
import { join } from "node:path";
import { saveOutsideRead } from "../../../src/data/task/index.ts";
import type { ItemEvent } from "../../../src/item/contract.ts";
import { recheckItem, reduceItem } from "../../../src/item/reduce.ts";
import { addFile, iso, MIN, REPO, type Data, type Replay } from "./replay.ts";
import type { Model } from "./worker.ts";

/** Something that happens once `when` holds. */
export type Event = { name: string; when: (r: Replay) => Promise<boolean> | boolean; run: (r: Replay) => Promise<void> };
export type Scenario = { model: Omit<Model, "culprit">; prs?: number; events?: () => Event[]; /** Lockfile jobs that get no answer. */ lostLocks?: number };

const send = (r: Replay, number: number, event: object): Promise<unknown> => reduceItem(r.db, { item: { repo: REPO, number }, at: iso(Date.now()), ...event } as ItemEvent);
const set = (r: Replay, number: number, table: string, what: string, ...args: string[]): Promise<unknown> => r.db.prepare(`UPDATE ${table} SET ${what} WHERE repo = ? AND number = ?`).run(...args, REPO, number);
const touched = (r: Replay, n: number): void => { r.gh.change((s) => { s.pulls[n]!.updatedAt = iso(Date.now()); }); };

/** What people and other tools do to the PRs of a car on any day. None of it takes the approved version back. */
const routine: Record<string, (r: Replay, number: number, head: string) => Promise<unknown>> = {
  "another reviewer's finding": async (r, n, head) => {
    const at = iso(Date.now());
    await saveOutsideRead(r.db, { repo: REPO, number: n }, head, [{ id: `T${n}`, kind: "thread", login: "coderabbitai", access: "app", url: null, at, file: "src/a.rs", line: 3 }] as never, at);
    await send(r, n, { kind: "outside-read", head, readAt: at });
  },
  "a question about a part a review found": async (r, n) => {
    await set(r, n, "item_state", "parts = ?", JSON.stringify([{ n: 1, title: "Drops the last row", detail: "x", source: "review", blocking: true, severity: "high", file: "a.rs", line: 1, state: "listed", stop: "regression", class: "regression" }]));
    await recheckItem(r.db, { repo: REPO, number: n }, iso(Date.now()), "recheck");
  },
  "a review that comments": (r, n) => send(r, n, { kind: "review-submitted", reviewer: "boss", state: "COMMENTED" }),
  "a comment": (r, n) => send(r, n, { kind: "comment", author: "someone", commentId: `c${n}` }),
  "a push": async (r, n, head) => {
    const next = addFile(join(r.dir, "extra.git"), head, `replay/push-${n}.txt`, `${n}\n`, `Change ${n} again`);
    r.gh.git(["update-ref", `refs/pull/${n}/head`, next]);
    r.gh.change((s) => { s.pulls[n]!.head = next; });
    for (const t of ["items", "pr_checks"]) await set(r, n, t, "head_oid = ?", next);
    await send(r, n, { kind: "head-moved", head: next, own: false, pusher: null });
  },
};

const cars = (r: Replay, state: string) => r.db.prepare("SELECT id, members, replaces, created_at FROM train_cars WHERE repo = ? AND kind = 'train' AND state = ? ORDER BY created_at").all(REPO, state) as Promise<{ id: string; members: string; replaces: string | null; created_at: number }[]>;
const jobs = async (r: Replay): Promise<number> => Number(((await r.db.prepare("SELECT count(*) AS n FROM train_jobs WHERE repo = ? AND kind = 'build'").get(REPO)) as { n: number }).n);

const busy = (): Event[] => [
  {
    name: "pushes, comments, findings and questions on ten PRs of the first car", when: async (r) => (await cars(r, "testing")).length > 0,
    run: async (r) => {
      const rows = await r.db.prepare("SELECT pr, sha FROM train_entries WHERE repo = ? AND state = 'riding' ORDER BY id").all(REPO) as { pr: number; sha: string }[];
      const some = rows.filter((e) => Number(e.pr) !== r.data.culprit), step = Math.max(1, Math.floor(some.length / 10));
      for (const [i, [what, act]] of Object.entries(routine).entries()) for (const e of [some[i * 2 * step], some[(i * 2 + 1) * step]].filter((one) => one !== undefined)) {
        const n = Number(e.pr);
        await act(r, n, e.sha);
        touched(r, n);
        await set(r, n, "items", "updated_at = ?", iso(Date.now()));
        r.touched.add(n);
        r.say(`   #${n}: ${what}`);
      }
    },
  },
  {
    name: "GitHub shows an earlier state of one riding PR for four minutes", when: async (r) => (await cars(r, "testing")).some((c) => c.replaces !== null),
    run: async (r) => {
      const n = [...r.touched][0]!, p = r.gh.state.pulls[n]!;
      r.gh.change((s) => { s.stale[n] = { head: r.gh.git(["rev-parse", `${p.head}^`]), updatedAt: iso(Date.now() - 600 * MIN), until: iso(Date.now() + 4 * MIN) }; });
      await set(r, n, "items", "updated_at = ?", iso(Date.now()));
    },
  },
  {
    name: "someone merges a change into the default branch while the successor's CI runs", when: async (r) => (await cars(r, "testing")).some((c) => c.replaces !== null && Date.now() > Number(c.created_at) + 5 * MIN),
    run: async (r) => { r.gh.moved(addFile(join(r.dir, "extra.git"), r.gh.mainHead(), "replay/outside.txt", "outside\n", "An outside change")); await r.wake(); },
  },
  // Each is set when the next one of its kind is the one meant.
  { name: "the worker of the second build will be killed in the middle of it", when: async (r) => (await cars(r, "testing")).length > 0, run: async (r) => { r.gh.change((s) => { s.kills.push({ match: "^git .*commit-tree", at: Math.ceil(r.all.length / 2) }); }); } },
  { name: "the worker that lands will be killed once GitHub has merged", when: async (r) => (await jobs(r)) > 0, run: async (r) => { r.gh.change((s) => { s.kills.push({ match: "^after gh api -X PUT .*/merge", at: 1 }); }); } },
];

export const scenarios: Record<string, Scenario> = {
  culprit: { model: { afterMin: 6 } },
  busy: { model: { afterMin: 6 }, events: busy, lostLocks: 1 },
  silent: { model: { afterMin: null } },
  big: { model: { afterMin: 6 }, prs: 500, events: () => [{ name: "the worker of the first build will be killed in the middle of it", when: () => true, run: async (r) => { r.gh.change((s) => { s.kills.push({ match: "^git .*commit-tree", at: Math.ceil(r.all.length * 0.6) }); }); } }] },
};
export type { Data };
