// The lockfile build of an autorepin in a repository whose automatic work is off (src/task/kinds/repin-run.ts): it names its pull
// request, so an environment claims it when a person started that pull request; when nobody did, no environment may take it, and
// the run ends with the reason instead of waiting for it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { putRepos, TEST_OWNER, trackRepo } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";
import { createEnv, hello } from "../src/build/envs.ts";
import { cancelTasks, claimTasks, loadTasks } from "../src/data/build/index.ts";
import { cancelTask, pickTasks } from "../src/build/tasks.ts";
import type { Task, TaskRun } from "../src/task/contract.ts";
import type { RepinDeps } from "../src/task/kinds/autorepin.ts";
import { runRepin } from "../src/task/kinds/repin-run.ts";

const MERGE = "a".repeat(40), OLD = "b".repeat(40);
const root = mkdtempSync(join(SCRATCH, "repin-scope-"));
process.env.AUTOCRAFT_FIXUP_DIR = join(root, "fixups");

/** The app's repository on disk, which the run's GitHub fetches read instead: a pull request head that pins `libs`. */
const remote = join(root, "remotes", TEST_OWNER, "app.git");
mkdirSync(remote, { recursive: true });
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: remote, encoding: "utf8" }).trim();
git("init", "-q", "-b", "main");
git("config", "uploadpack.allowAnySHA1InWant", "true");
writeFileSync(join(remote, "Cargo.toml"), `[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nlibs = { git = "https://github.com/${TEST_OWNER}/libs", rev = "${OLD}" }\n`);
writeFileSync(join(remote, "Cargo.lock"), `version = 4\n\n[[package]]\nname = "libs"\nversion = "0.1.0"\nsource = "git+https://github.com/${TEST_OWNER}/libs?rev=${OLD}#${OLD}"\n`);
git("add", ".");
git("commit", "-q", "-m", "base");
const HEAD = git("rev-parse", "HEAD");
// The run's git allows no file transport; this names it as the only one, so nothing here reaches the network either.
Object.assign(process.env, { GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.file://${join(root, "remotes")}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/" });

const pin: RepinDeps = {
  tracked: async () => ["app", "libs"],
  merge: async () => ({ defaultBranch: "main", state: "MERGED", base: "main", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: MERGE }),
  // The merge commit is on every branch; the commit the head pins was left off by a squash merge.
  onBranch: async (_dep, _branch, sha) => ({ on: sha === MERGE, first: MERGE }),
  now: () => Date.parse("2026-01-02T00:00:00Z"),
};

const t = await testDatabase();
const db = await t.open({ app: true });
after(() => t.close());

test("with automatic work off, an autorepin's lockfile build is claimed for a started pull request, and ends the run with the reason for one nobody started", { timeout: 60_000 }, async () => {
  await putRepos(db, [{ name: "app", visibility: "public", default_branch: "main" }, { name: "libs", visibility: "public", default_branch: "main" }]);
  for (const name of ["app", "libs"]) await trackRepo(db, name, 0);
  const at = "2026-01-01T00:00:00Z";
  await db.run(db.k.insertInto("item_state").values({ repo: "app", number: 7, kind: "pr", state: "working", goal: "merge", started_by: "mira", started_at: at, updated_at: at }));
  await createEnv(db, { id: "pods", label: "pods", kind: "local-sandbox", slots: 2 }, "op");
  await hello(db, "pods", { version: "1.0", capabilities: { os: "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 200, display: false, gpu: false, toolchains: ["rust-stable"] }, slots: 2 });
  const repin = (number: number) => runRepin(db, {
    id: number, item: { repo: "app", number }, kind: "do", scope: "push", pushes: true, instruction: "libs#12", trigger: { preset: "autorepin" }, requestedBy: null, headAtStart: HEAD,
  } as unknown as Task, { id: number, taskId: number } as unknown as TaskRun, { pin });

  let end: unknown = null;
  const started = repin(7).then((e) => { end = e; });
  let picked: number[] = [];
  for (const until = Date.now() + 20_000; !picked.length && end === null && Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
    picked = (await pickTasks(db, "pods", 1, Date.now())).picks.map((p) => p.id);
  }
  assert.equal(picked.length, 1, `an environment claims the started pull request's build (the run's end: ${JSON.stringify(end)})`);
  assert.deepEqual(await claimTasks(db, "pods", [{ id: picked[0]! }], at), picked);
  assert.equal((await cancelTasks(db, { ids: picked, queued: true }, "core"))[0]?.result, "already", "a cancel of queued builds leaves a claimed one running");
  await cancelTask(db, picked[0]!, "op");
  await started;

  const refused = await repin(8);
  assert.ok(refused.end === "outcome" && refused.outcome === "failed" && refused.cannot?.rule === "build-scope", JSON.stringify(refused));
  assert.match(refused.why, /automatic work is off for app and nobody started app#8/);
  const build = Number(/build task (\d+)/.exec(refused.why)?.[1]);
  assert.equal((await loadTasks(db, [build])).get(build)?.state, "cancelled", "the build nobody may take leaves the queue");
});
