// Commits AutoCraft made that GitHub does not have (`unpushed_commits`, src/build/clone-commit.ts), kept as git packs so a process
// with another clone can read them.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { LIVE_STATES } from "./types.ts";

/** `parents`: the commits the pack was made without, which a clone needs before it can take the pack. */
export type UnpushedCommit = { repo: string; sha: string; parents: string[]; pack: Uint8Array };

/** Keeps the row of a commit that has one for longer (`kept_at`); false when it has none. 1 statement. */
export async function touchUnpushed(db: Db, repo: string, sha: string, at: string): Promise<boolean> {
  const q = queryDb(db);
  // In a write, as saveUnpushed: it waits for a prune under way (pruneUnpushed) on every kind of handle.
  return await db.write(async () => (await q.run(q.k.updateTable("main.unpushed_commits").set({ kept_at: at }).where("repo", "=", repo).where("sha", "=", sha))).changes > 0);
}

/** Stores a commit. The same commit stored meanwhile only gets the later `kept_at`: its pack holds the same objects. 1 statement. */
export async function saveUnpushed(db: Db, c: UnpushedCommit, at: string): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => await q.run(q.k.insertInto("main.unpushed_commits").values({ repo: c.repo, sha: c.sha, parents: JSON.stringify(c.parents), pack: c.pack, bytes: c.pack.length, kept_at: at })
    .onConflict((oc) => oc.columns(["repo", "sha"]).doUpdateSet({ kept_at: at }))));
}

/** The stored commit, or null. 1 statement, `alone`. */
export async function loadUnpushed(db: Db, repo: string, sha: string): Promise<UnpushedCommit | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.unpushed_commits").select(["parents", "pack"]).where("repo", "=", repo).where("sha", "=", sha), { alone: true });
  return r ? { repo, sha, parents: JSON.parse(r.parents) as string[], pack: r.pack } : null;
}

/** The stored commits among `shas`, null for one that is not stored. 1 statement, `alone`, for up to a chunk of them. */
export async function loadUnpushedAll(db: Db, repo: string, shas: readonly string[]): Promise<Map<string, UnpushedCommit | null>> {
  const q = queryDb(db);
  const out = new Map<string, UnpushedCommit | null>(shas.map((s) => [s, null]));
  for (const part of kx.chunks([...out.keys()])) {
    for (const r of await q.all(q.k.selectFrom("main.unpushed_commits").select(["sha", "parents", "pack"]).where("repo", "=", repo).where(kx.inList(db, "sha", part)), { alone: true })) {
      out.set(r.sha, { repo, sha: r.sha, parents: JSON.parse(r.parents) as string[], pack: r.pack });
    }
  }
  return out;
}

/**
 * Deletes the commits last kept before `before`, except those a live workspace has as its base (a rebuild of its volume is seeded
 * from it again) and those a commit that stays was packed without. Returns how many.
 */
export async function pruneUnpushed(db: Db, before: string): Promise<number> {
  // One write: a commit kept, or a workspace requested at one, between the read and the delete would stay without its parents.
  return await db.write(async () => await prune(db, before));
}

async function prune(db: Db, before: string): Promise<number> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.unpushed_commits as c").select((eb) => [
    "c.repo", "c.sha", "c.parents", "c.kept_at",
    eb.selectFrom("main.workspaces as w").select((w) => w.fn.countAll<number>().as("n")).whereRef("w.repo", "=", "c.repo").whereRef("w.base_sha", "=", "c.sha").where("w.state", "in", LIVE_STATES).as("live"),
  ]), { label: "build.unpushedCommits" });
  const by = new Map(rows.map((r) => [`${r.repo}\0${r.sha}`, r]));
  const stays = new Set<string>();
  const todo = rows.filter((r) => r.kept_at >= before || Number(r.live) > 0);
  for (let r = todo.pop(); r; r = todo.pop()) {
    const key = `${r.repo}\0${r.sha}`;
    if (stays.has(key)) continue;
    stays.add(key);
    for (const p of JSON.parse(r.parents) as string[]) {
      const parent = by.get(`${r.repo}\0${p}`);
      if (parent) todo.push(parent);
    }
  }
  const gone = new Map<string, string[]>();
  for (const r of rows) {
    if (stays.has(`${r.repo}\0${r.sha}`)) continue;
    const shas = gone.get(r.repo);
    if (shas) shas.push(r.sha);
    else gone.set(r.repo, [r.sha]);
  }
  let n = 0;
  for (const [repo, shas] of gone) {
    for (const part of kx.chunks(shas)) {
      n += (await q.run(q.k.deleteFrom("main.unpushed_commits").where("repo", "=", repo).where(kx.inList(db, "sha", part)))).changes;
    }
  }
  return n;
}
