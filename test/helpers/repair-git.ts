// A real bare repository as AutoCraft's clone, with commits made in it, and the repair batch's GitHub seam (src/repair/github.ts) over it:
// GitHub's branches and pushes are kept in memory.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { saveSettings } from "../../src/data/control/index.ts";
import { ensureItemRow, writeItemRow } from "../../src/data/item/index.ts";
import { loadRepos } from "../../src/data/mirror/index.ts";
import { addBatches } from "../../src/data/repair/index.ts";
import { exec, type Exec } from "../../src/github/git.ts";
import { BatchGit } from "../../src/merge/batch-git.ts";
import type { Querier } from "../../src/mirror.ts";
import { repairGithubOf } from "../../src/repair/github.ts";
import { reloadRepoOwners } from "../../src/repos.ts";
import { SCRATCH } from "../scratch.ts";
import { T0, type World } from "../world-db.ts";
import type { Db } from "./raw-db.ts";
import { TEST_OWNER } from "./repos.ts";

const WHO = { GIT_AUTHOR_NAME: "alice", GIT_AUTHOR_EMAIL: "alice@example.invalid", GIT_COMMITTER_NAME: "alice", GIT_COMMITTER_EMAIL: "alice@example.invalid" };

export async function repairGit(db: Db, querier?: () => Querier) {
  const root = mkdtempSync(join(SCRATCH, "repair-git-"));
  const git = new BatchGit(exec, root, "app");
  await git.init();
  let n = 0;
  const commit = async (parents: string[], files: Record<string, string>): Promise<string> => {
    const from = parents.length ? await git.treeOf(parents[0]!) : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const t = await git.withFiles(from, Object.entries(files).map(([path, content]) => ({ path, mode: "100644", content })), join(git.dir, `index-${++n}`));
    const date = `${1_700_000_000 + n} +0000`;
    return (await git.must(["commit-tree", t, ...parents.flatMap((p) => ["-p", p]), "-m", `c${n}`], { env: { ...WHO, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })).trim();
  };
  await db.run(db.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
  // AutoCraft's branches go to the box account's fork here: the app identity needs an installation token.
  await saveSettings(db, [{ key: "github_identity", value: "box" }], "test");
  await reloadRepoOwners(db);
  /** GitHub's branches, and every push that reached them. */
  const refs = new Map<string, string>(), pushes: string[][] = [];
  /** The pull requests opened on GitHub, by branch; the first is number `OPENED`. */
  const prs = new Map<string, number>();
  const run: Exec = async (cmd, args, opts) => {
    if (cmd === "git" && args.includes("push")) {
      pushes.push(args);
      const [sha, ref] = args.at(-1)!.split(":refs/heads/") as [string, string];
      refs.set(ref, sha);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "gh") {
      if (args.join(" ") === "api user") return { code: 0, stdout: JSON.stringify({ login: "autocraft-box", id: 7, node_id: "N7" }), stderr: "" };
      if (args.includes(".parent.full_name")) return { code: 0, stdout: `${TEST_OWNER}/app\n`, stderr: "" };
      const del = /git\/refs\/heads\/(.+)$/.exec(args.includes("DELETE") ? args.find((a) => a.includes("/git/refs/heads/")) ?? "" : "")?.[1];
      if (del) return refs.delete(del) ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      const ref = /git\/ref\/heads\/(.+)$/.exec(args.find((a) => a.includes("/git/ref/heads/")) ?? "")?.[1];
      if (ref) return refs.has(ref) ? { code: 0, stdout: `${refs.get(ref)}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      if (args[0] === "pr" && args[1] === "create") {
        const branch = args[args.indexOf("--head") + 1]!.split(":").at(-1)!;
        prs.set(branch, OPENED + prs.size);
        return { code: 0, stdout: `https://github.com/${TEST_OWNER}/app/pull/${prs.get(branch)}\n`, stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "close") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: "[]", stderr: "" };
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    }
    return await exec(cmd, args, opts);
  };
  return { git, commit, gh: repairGithubOf({ exec: run, root, ...(querier && { querier }) }), refs, pushes, prs };
}

/** The number of the first pull request opened in `repairGit`. */
export const OPENED = 5000;

/** PR #n of `w` as `batch and fix` left it: approved at `head`, waiting for a batch, or in `batch`. */
export async function repairMemberPr(w: World, n: number, head: string, batch: number | null): Promise<void> {
  await w.pr(n, { head, author: `dev${n}`, ci: "failure" });
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
  const row = await ensureItemRow(w.db, { repo: "app", number: n }, "pr", T0), by = { login: "op", at: T0, via: "github" as const, head };
  assert.ok(await writeItemRow(w.db, {
    ...row, state: "waiting", goal: "merge", started: by, approved: by, acceptedHead: head, repair: { kind: "member", head, at: T0, by, batch, pr: null, asked: null },
wait: { kind: "github", ref: `item:app#${n}`, since: T0, detail: { what: "repair", head } },
  }, row.version));
}

/** A batch of `numbers` that is due to be built, its members' commits in a real repository; `conflicts`: the member that changes what the first one does. */
export async function repairBatchOf(w: World, numbers: readonly number[], conflicts?: number) {
  const heads = new Map<number, string>();
  const g = await repairGit(w.db, () => ({
    query: async () => ({ repository: Object.fromEntries([...heads].map(([number, headRefOid]) => [`p${number}`, { number, state: "OPEN", isDraft: false, headRefOid }])) }),
  }) as unknown as Querier);
  const main = await g.commit([], { "a.txt": "one\n" });
  for (const n of numbers) heads.set(n, await g.commit([main], n === numbers[0] || n === conflicts ? { "a.txt": `${n}\n` } : { [`${n}.txt`]: "new\n" }));
  // The default branch's head needs no fetch from GitHub.
  const gh = { ...g.gh, mainHead: async (db: Db, repo: string) => { await loadRepos(db, { names: [repo] }); return main; } };
  const by = { login: "op", at: T0, via: "github" as const, head: heads.get(numbers[0]!)! };
  const [batch] = await addBatches(w.db, [{ repo: "app", parent: null, by, origin: "test", members: numbers.map((number) => ({ number, head: heads.get(number)! })) }], T0);
  for (const n of numbers) await repairMemberPr(w, n, heads.get(n)!, batch!.id);
  return { ...g, gh, main, heads, batch: batch! };
}
