// Replays a real car on the new merge train: the real merge job (worker.ts) on Postgres with real git, job after job on workers that take
// turns, as in the runner's pool. This process is all the rest of the service and the world: the clock, CI's and people's events, the
// sessions that resolve conflicts, the lockfile jobs, and the checks of what came of it. README.md says how to run it.
import assert from "node:assert/strict";
import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { clockOffset, setOffset, Wall } from "./clock.ts";
import { FakeGithub, type FailedLog } from "./github.ts";
import type { FromWorker, Report, ToWorker } from "./worker.ts";
import type { Event, Scenario } from "./scenarios.ts";

const { installFactsDeps } = await import("../../../src/item/facts.ts");
const { itemStep } = await import("../../../src/runner/core-steps.ts");
const { stepMaxMin } = await import("../../../src/stages/registry.ts");
const { reduceItem } = await import("../../../src/item/reduce.ts");
const { wakeMergeLane } = await import("../../../src/data/merge/lanes.ts");
type Db = Awaited<ReturnType<typeof import("../../helpers/raw-db.ts")["connectDb"]>>;

export const REPO = "app", MIN = 60_000;
const APPROVER = "maint";
export const iso = (ms: number): string => new Date(ms).toISOString();
type Pr = { number: number; head: string };
/** `rehearsal.json` of the data directory; its paths are relative to it. */
export type Data = {
  /** A bare repository that holds the commits. */
  objects: string;
  base: string;
  /** The car as it was: its tip, and its PRs in order. */
  tip: string; members: Pr[];
  /** The cars above it. A head the repository lacks is replaced by a commit that adds one file. */
  above: Pr[][];
  culprit: number; logs: FailedLog[];
  upstreams: { name: string; owner: string; objects: string; head: string }[];
  /** The lockfile a lockfile job gives back, by path: the file. */
  locks: Record<string, string>;
};
export type Replay = {
  dir: string; db: Db; url: string; gh: FakeGithub; data: Data; all: Pr[]; scenario: Scenario; touched: Set<number>; reports: Report[];
  say(line: string): void; wake(): Promise<void>;
};
type Options = { dir: string; dataDir: string; data: Data; scenario: Scenario; prs: number; ghMs: number; ciMin: number; lockMin: number; sessionMin: number; untilMin: number; workers: number };

// ---- git and the rows -----------------------------------------------------------------------------------------------------------

const WHO = Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((k) => [[`GIT_${k}_NAME`, "replay"], [`GIT_${k}_EMAIL`, "replay@example.test"]]));
const git = (dir: string, args: string[], input = "", env: Record<string, string> = {}): string => execFileSync("git", ["-c", "safe.bareRepository=all", `--git-dir=${dir}`, ...args], {
  encoding: "utf8", input, maxBuffer: 1 << 28, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...WHO, GIT_CONFIG_GLOBAL: "/dev/null", ...env },
}).trim();

/** A bare repository that reads the objects of `from` where it has none of its own. */
function bareOver(dir: string, from: string): void {
  // Without the real merge bases git finds conflicts that the real train never met.
  assert.ok(!existsSync(join(from, "shallow")), `${from} is a shallow clone: the replay needs its full history`);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--bare", "--quiet", dir]);
  writeFileSync(join(dir, "objects/info/alternates"), `${join(from, "objects")}\n`);
}

/** The tree of `at` with these files, each `mode blob`. */
function treeWith(repo: string, at: string, files: Record<string, string>): string {
  const env = { GIT_INDEX_FILE: join(repo, `index.${process.pid}`) };
  git(repo, ["read-tree", at], "", env);
  git(repo, ["update-index", "--index-info"], Object.entries(files).map(([path, blob]) => `${blob}\t${path}\n`).join(""), env);
  return git(repo, ["write-tree"], "", env);
}
/** A commit on `parent` that adds the file `path`. */
export const addFile = (repo: string, parent: string, path: string, text: string, message: string): string =>
  git(repo, ["commit-tree", treeWith(repo, parent, { [path]: `100644 ${git(repo, ["hash-object", "-w", "--stdin"], text)}` }), "-p", parent, "-m", message]);

async function setUp(o: Options): Promise<Replay> {
  const { dir, data } = o, slug = "home-org/app", extra = join(dir, "extra.git"), from = resolve(o.dataDir, data.objects);
  bareOver(extra, from);
  const has = (sha: string): boolean => { try { git(extra, ["cat-file", "-e", `${sha}^{commit}`]); return true; } catch { return false; } };
  const real = (p: Pr): Pr => (has(p.head) ? p : { number: p.number, head: addFile(extra, data.base, `replay/${p.number}.txt`, `${p.number}\n`, `Change ${p.number}`) });
  // A smaller replay takes the PRs around the culprit.
  const at = data.members.findIndex((p) => p.number === data.culprit), first = Math.max(0, Math.min(at - Math.floor(o.prs / 2), data.members.length - o.prs));
  const all = [...data.members.slice(first, first + o.prs), ...(o.prs > data.members.length ? data.above.flat() : [])].slice(0, o.prs).map(real);
  for (let n = 1; all.length < o.prs; n++) all.push(real({ number: 700_000 + n, head: "0".repeat(40) }));
  const origin = join(dir, "github", `${slug}.git`), clone = join(dir, "clones", REPO);
  for (const d of [origin, clone]) bareOver(d, extra);
  git(origin, ["update-ref", "--stdin"], [`create refs/heads/main ${data.base}`, ...all.map((p) => `create refs/pull/${p.number}/head ${p.head}`)].join("\n") + "\n");
  for (const u of data.upstreams) {
    const there = join(dir, "github", `${u.owner}/${u.name}.git`), here = join(dir, "clones", u.name);
    for (const d of [there, here]) bareOver(d, resolve(o.dataDir, u.objects));
    git(there, ["update-ref", "refs/heads/main", u.head]);
    // The clone has it already, as the service's has after its first fetch.
    git(here, ["update-ref", "refs/train/upstream", u.head]);
  }
  const gh = new FakeGithub(dir), now = Date.now(), t0 = iso(now - 60 * MIN);
  const jobs = ["fmt", "clippy", "docs", "deny", "wasm", "macos", "linux gpu"], logs = data.logs.map((l) => ({ ...l, file: resolve(o.dataDir, l.file) }));
  gh.save({
    slug, branch: "main", login: "box", culprits: all.filter((p) => p.number === data.culprit).map((p) => p.head), failMin: Math.round(o.ciMin / 3), ciMin: o.ciMin, rerunMin: Math.round(o.ciMin * 0.8), jobs, logs, ghMs: o.ghMs,
    pulls: Object.fromEntries(all.map((p) => [p.number, { ...p, state: "OPEN" as const, updatedAt: t0 }])), cars: {}, runs: {}, next: 900_000, stale: {}, kills: [], landings: [], comments: [],
  });
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin/gh"), `#!/bin/sh\nexec '${process.execPath}' --no-warnings '${join(import.meta.dirname, "gh.ts")}' '${dir}' "$@"\n`, { mode: 0o700 });
  writeFileSync(join(dir, "model.json"), JSON.stringify({ ...o.scenario.model, culprit: data.culprit }));
  Object.assign(process.env, { PATH: `${join(dir, "bin")}:${process.env.PATH}`, GIT_ALLOW_PROTOCOL: "file", AUTOCRAFT_FIXUP_DIR: join(dir, "clones") });

  // The rows of an instance whose PRs are approved and queued, at the real heads.
  const { world } = await import("../../world-db.ts");
  const { putRepos } = await import("../../helpers/repos.ts");
  const { createEnv } = await import("../../../src/build/envs.ts");
  const { savePermissions } = await import("../../../src/data/access/index.ts");
  const { REPO_SETTINGS, saveSettings } = await import("../../../src/data/control/index.ts");
  installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }) });
  const w = await (await world()).repo(), db = w.db as Db;
  for (const [k, v] of [["core_v2", "1"], ["pipeline_login", "box"]] as const) await db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(k, v);
  await saveSettings(db, [
    { key: REPO_SETTINGS.mergeEngine.name, repo: REPO, value: "new" },
    { key: REPO_SETTINGS.mergeExpected.name, repo: REPO, value: JSON.stringify([...logs.map((l) => l.job), ...jobs].map((name) => ({ name, app: "github-actions", usualMs: o.ciMin * MIN }))) },
  ], "replay");
  for (const u of data.upstreams) {
    await putRepos(db, { name: u.name, owner: u.owner, visibility: "public", default_branch: "main" });
    await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 0) ON CONFLICT DO NOTHING").run(u.name, t0);
  }
  for (const [i, p] of all.entries()) {
    const queued = iso(now - 60 * MIN + i);
    await w.pr(p.number, { head: p.head });
    await db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = ? AND number = ?").run(REPO, p.number);
    await db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, wait_detail, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES (?, ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, ?, 'direct', ?, ?)`).run(REPO, p.number, APPROVER, t0, p.head, t0, JSON.stringify({ head: p.head, running: 0, total: 1 }), p.head, queued, t0);
    await db.prepare("INSERT INTO outside_reads (repo, number, head, read_at, open, failures) VALUES (?, ?, ?, ?, '[]', 0)").run(REPO, p.number, p.head, t0);
    await db.prepare("INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at) VALUES (?, ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)").run(REPO, p.number, p.head, t0, t0);
  }
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test" } }, "op");
  await savePermissions(db, [{ login: APPROVER, repo: REPO, permission: "write", checkedAt: iso(now) }] as never);
  await db.prepare("INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES (?, ?, 'main', 'success', '[]', '[]', ?, ?, ?, ?)").run(REPO, data.base, t0, t0, t0, t0);
  const wake = () => wakeMergeLane(db, REPO, iso(Date.now()));
  await wake();
  return { dir, db, url: w.file, gh, data, all, scenario: o.scenario, touched: new Set(), reports: [], wake,
    say(line) { const l = `${iso(Date.now()).slice(11, 19)} ${line}`; console.log(l); appendFileSync(join(dir, "replay.log"), `${l}\n`); } };
}

// ---- the rest of the service ----------------------------------------------------------------------------------------------------

const overdue = (r: Replay, min: number) => iso(Date.now() - min * MIN);

/** Ends the lockfile jobs whose time is over with the stored lockfile. Times of the open ones. */
async function lockJobs(r: Replay, o: Options, left: { lost: number }): Promise<boolean> {
  const { storeArtifact, tempPath } = await import("../../../src/build/artifacts.ts");
  const { artifactOf } = await import("../../../src/merge/train/repin.ts");
  const due = await r.db.prepare("SELECT id, plan FROM build_tasks WHERE step = 'merge-repin' AND state IN ('queued', 'claimed', 'running') AND queued_at <= ?").all(overdue(r, o.lockMin)) as { id: number; plan: string }[];
  for (const t of due) {
    const id = Number(t.id), lost = left.lost > 0;
    if (lost) { left.lost--; await r.db.prepare("UPDATE build_tasks SET state = 'lost', ended_at = ? WHERE id = ?").run(iso(Date.now()), id); } else {
      await r.db.prepare("UPDATE build_tasks SET state = 'running' WHERE id = ?").run(id);
      for (const [path, file] of Object.entries(r.data.locks)) { const tmp = await tempPath(id); copyFileSync(resolve(o.dataDir, file), tmp); await storeArtifact(r.db, id, artifactOf(path), tmp); }
      await r.db.prepare("UPDATE build_tasks SET state = 'done', ended_at = ?, results = ? WHERE id = ?").run(iso(Date.now()), JSON.stringify((JSON.parse(t.plan) as { name: string }[]).map((s) => ({ step: s.name, exitCode: 0, timedOut: false, durationMs: 60_000 }))), id);
    }
    r.say(`-- the lockfile job ${id} ${lost ? "is lost with its machine" : "ended"}`);
  }
  return due.length > 0;
}

/** Ends the conflict sessions whose time is over: each file of the conflict as the real car had it after this PR. */
async function sessions(r: Replay, o: Options): Promise<boolean> {
  const { moveTask } = await import("../../../src/data/task/index.ts");
  const { addResolution } = await import("../../../src/data/landing/index.ts");
  const due = await r.db.prepare("SELECT id, number, trigger, head_at_start FROM tasks WHERE repo = ? AND kind = 'conflict' AND state IN ('queued', 'running') AND created_at <= ? ORDER BY id").all(REPO, overdue(r, o.sessionMin)) as { id: number; number: number; trigger: string; head_at_start: string }[];
  if (!due.length) return false;
  const extra = join(r.dir, "extra.git"), clone = join(r.dir, "clones", REPO);
  const real = new Map(git(extra, ["log", "--first-parent", "--format=%H %P", `${r.data.base}..${r.data.tip}`]).split("\n").map((l) => l.split(" ")).map(([sha, , head]) => [head, sha!]));
  for (const t of due) {
    const number = Number(t.number), head = r.all.find((p) => p.number === number)!.head, base = (JSON.parse(t.trigger) as { base: string }).base;
    let said = "";
    try { said = git(clone, ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", base, head]); } catch (e) { said = String((e as { stdout: string }).stdout); }
    const [tree = "", ...paths] = said.split("\0").filter(Boolean);
    const files = Object.fromEntries(paths.map((path) => [path, git(clone, ["ls-tree", real.get(head) ?? head, "--", path]).split("\t")[0]!.replace(" blob ", " ") || `0 ${"0".repeat(40)}`]));
    const commit = git(clone, ["commit-tree", treeWith(clone, tree, files), "-p", base, "-p", head, "-m", `Resolve ${number}`]);
    const at = iso(Date.now());
    await addResolution(r.db, { repo: REPO, number, head }, { base, commit, taskId: Number(t.id), at });
    await moveTask(r.db, Number(t.id), ["queued", "running"], { state: "done", at, outcome: "pushed" } as never);
    await reduceItem(r.db, { item: { repo: REPO, number }, at, kind: "sweep" } as never);
  }
  r.say(`-- ${due.length} conflicts resolved: ${due.map((t) => `#${t.number}`).join(", ")}`);
  return true;
}

/** GitHub's webhooks on the PRs that a landing merged. */
async function merged(r: Replay, told: Set<number>): Promise<void> {
  for (const p of Object.values(r.gh.state.pulls)) {
    if (p.state !== "MERGED" || told.has(p.number)) continue;
    told.add(p.number);
    for (const t of ["items", "pr_checks"]) await r.db.prepare(`UPDATE ${t} SET state = 'MERGED' WHERE repo = ? AND number = ?`).run(REPO, p.number);
    await reduceItem(r.db, { item: { repo: REPO, number: p.number }, at: iso(Date.now()), kind: "merged", by: "box", sha: p.head } as never);
  }
}

/** The next time that anything outside the train is due: CI, a lockfile job, a session, the model. */
async function nextOutside(r: Replay, o: Options): Promise<number[]> {
  const one = async (sql: string, min: number): Promise<number[]> => (await r.db.prepare(sql).all() as { at: string }[]).map((x) => Date.parse(x.at) + min * MIN);
  const asked = join(r.dir, "asked.json"), after = r.scenario.model.afterMin;
  return [
    ...[r.gh.nextCi()].filter((t) => t !== null),
    ...await one("SELECT queued_at AS at FROM build_tasks WHERE step = 'merge-repin' AND state IN ('queued', 'claimed', 'running')", o.lockMin),
    ...await one("SELECT created_at AS at FROM tasks WHERE kind = 'conflict' AND state IN ('queued', 'running')", o.sessionMin),
    ...(after !== null && existsSync(asked) ? Object.values(JSON.parse(readFileSync(asked, "utf8")) as Record<string, number>).map((t) => t + after * MIN) : []),
  ];
}

// ---- the workers ----------------------------------------------------------------------------------------------------------------

class Worker {
  child: ChildProcess | null = null;
  private readonly r: Replay;
  constructor(r: Replay) { this.r = r; }
  private async start(): Promise<ChildProcess> {
    const child = this.child = fork(join(import.meta.dirname, "worker.ts"), { execArgv: process.execArgv, env: { ...process.env, REPLAY_WORKER: this.r.dir, REPLAY_OFFSET: String(clockOffset()), REPLAY_DB: this.r.url } });
    child.once("exit", () => { this.child = null; });
    await this.answer("ready");
    return child;
  }
  /** Its next message of this kind; null when it ended first. */
  private answer<K extends FromWorker["op"]>(op: K): Promise<Extract<FromWorker, { op: K }> | null> {
    const child = this.child!;
    return new Promise((ok) => {
      const done = (m: FromWorker | null) => { child.off("message", hear); child.off("exit", gone); ok(m as never); };
      const hear = (m: FromWorker) => { if (m.op === op) done(m); }, gone = () => done(null);
      child.on("message", hear).once("exit", gone);
    });
  }
  private send(m: ToWorker): void { this.child?.send(m, () => {}); }
  clock(): void { this.send({ op: "clock", offset: clockOffset() }); }
  /** How many of the train's jobs go on in it, and whether one computes and does not only wait for the clock. */
  async busy(): Promise<{ busy: boolean; jobs: number }> { if (!this.child) return { busy: false, jobs: 0 }; const said = this.answer("busy"); this.send({ op: "busy" }); return (await said) ?? { busy: false, jobs: 0 }; }
  /** Runs one merge job, killed at its time limit. Null: its process ended before it did. */
  async job(id: number, resumes: number): Promise<Report | null> {
    const child = this.child ?? await this.start(), limit = setTimeout(() => child.kill("SIGKILL"), stepMaxMin("merge")! * MIN);
    this.clock();
    const said = this.answer("done");
    this.send({ op: "job", id, resumes });
    try { return (await said)?.report ?? null; } finally { clearTimeout(limit); }
  }
  stop(): void { this.child?.kill("SIGKILL"); }
}

async function jobRow(db: Db): Promise<number> {
  const at = iso(Date.now());
  const had = await db.prepare("SELECT id FROM jobs WHERE step = 'merge' AND state = 'queued' AND repo = ? ORDER BY id LIMIT 1").get(REPO) as { id: number } | undefined;
  if (had) { await db.prepare("UPDATE jobs SET state = 'running', started_at = ? WHERE id = ?").run(at, had.id); return Number(had.id); }
  return Number((await db.prepare("INSERT INTO jobs (step, params, repo, requested_by, state, requested_at, started_at) VALUES ('merge', '{}', ?, 'core', 'running', ?, ?) RETURNING id").get(REPO, at, at) as { id: number }).id);
}

const carsText = async (r: Replay): Promise<string> => (await r.db.prepare("SELECT kind, tip_sha, members, state FROM train_cars WHERE repo = ? AND state IN ('testing', 'landing') ORDER BY created_at").all(REPO) as { kind: string; tip_sha: string; members: string; state: string }[])
  .map((c) => `${c.kind === "probe" ? "probe " : ""}${c.tip_sha.slice(0, 7)} ${(JSON.parse(c.members) as number[]).length} PRs ${c.state}`).join(" | ") || "no car";
const text = (p: Report): string => `${(p.ms / 1000).toFixed(1)} s, ${p.steps} step${p.steps === 1 ? "" : "s"}, ${p.git.reduce((a, g) => a + g[1], 0)} git, ${p.trips} db trips, ${p.gh} gh, ${p.graphql} graphql, ${p.rssMb} MB`;

const sites = (p: Report): string => p.sites.filter(([, n]) => n).slice(0, 12).map(([k, n]) => `${n} ${k.slice(0, 90)}`).join(", ");

/** Runs jobs until nothing is in the train. False: the time ran out first. */
async function drive(r: Replay, o: Options, events: Event[]): Promise<boolean> {
  const workers = Array.from({ length: o.workers }, () => new Worker(r)), end = Date.now() + o.untilMin * MIN, told = new Set<number>(), left = { lost: o.scenario.lostLocks ?? 0 };
  const jump = (ms: number): void => { setOffset(clockOffset() + ms); writeFileSync(join(r.dir, "offset"), String(clockOffset())); for (const w of workers) w.clock(); };
  const busy = async () => { const all = await Promise.all(workers.map((w) => w.busy())); return { busy: all.some((w) => w.busy), jobs: all.some((w) => w.jobs > 0) }; };
  /** Moves the clock on; in small parts while a job waits for its answer, as its worker holds it for a minute at a time. Ends early when one computes. */
  const passTime = async (ms: number): Promise<void> => {
    for (let left = ms; left > 0;) {
      const now = await busy();
      if (now.busy) return;
      const part = now.jobs ? Math.min(left, 20_001) : left;
      jump(part);
      left -= part;
      if (now.jobs) await new Promise((ok) => setTimeout(ok, 5));
    }
  };
  jump(0);
  let resumed: { id: number; resumes: number } | null = null, turn = 0;
  try {
    for (;;) {
      // Both are done before the train's polls look again.
      const news = [await lockJobs(r, o, left), await sessions(r, o)].some(Boolean);
      await merged(r, told);
      for (const e of [...events]) if (await e.when(r)) { events.splice(events.indexOf(e), 1); r.say(`-- ${e.name}`); await e.run(r); }
      await itemStep(r.db, iso(Date.now()), {}, {});
      const lane = await r.db.prepare("SELECT due_at FROM merge_lanes WHERE repo = ?").get(REPO) as { due_at: string | null } | undefined;
      const due = resumed ? 0 : lane?.due_at ? Date.parse(lane.due_at) : Date.now() + MIN;
      if (Date.now() > end) return false;
      if (due > Date.now()) {
        if ((await busy()).busy) { await new Promise((ok) => setTimeout(ok, 100)); continue; }
        if (news) { await passTime(10_001); continue; }
        const next = Math.min(due, ...(await nextOutside(r, o)).filter((t) => t > Date.now()));
        await passTime(Math.max(0, next - Date.now()) + 1);
        // CI's webhook wakes the train.
        if (next < due && Date.now() >= next && Object.keys(r.gh.state.runs).length) await r.wake();
        continue;
      }
      const job: { id: number; resumes: number } = resumed ?? { id: await jobRow(r.db), resumes: 0 };
      const n = r.reports.length + 1, w = turn++ % workers.length, before = await carsText(r), p = await workers[w]!.job(job.id, job.resumes);
      if (!p) {
        r.say(`job ${job.id} on worker ${w + 1}: KILLED; it resumes`);
        resumed = { id: job.id, resumes: job.resumes + 1 };
        continue;
      }
      resumed = null;
      await r.db.prepare("UPDATE jobs SET state = 'done', ended_at = ? WHERE id = ?").run(iso(Date.now()), job.id);
      r.reports.push(p);
      const cars = await carsText(r), quiet = !p.log.length && cars === before;
      if (!quiet || p.error || p.unknown.length) {
        r.say(`job ${n} on worker ${w + 1}: ${text(p)}; cars: ${cars}`);
        for (const l of [...p.log.slice(0, 14), ...(p.log.length > 14 ? [`... ${p.log.length - 14} more in train.log`] : [])]) console.log(`      ${l.slice(0, 330)}`);
        if (p.trips > 20) console.log(`      trips: ${sites(p)}`);
        if (p.error) r.say(`   ERROR ${p.error}`);
        if (p.unknown.length) r.say(`   not answered: ${[...new Set(p.unknown)].join(" ; ")}`);
      }
      const { live } = await r.db.prepare("SELECT (SELECT count(*) FROM train_entries WHERE repo = ? AND state IN ('waiting', 'riding')) + (SELECT count(*) FROM train_cars WHERE repo = ? AND state IN ('testing', 'landing')) AS live").get(REPO, REPO) as { live: number };
      if (Number(live) === 0 && r.gh.state.landings.length) return true;
    }
  } finally { for (const w of workers) w.stop(); }
}

// ---- what must hold ----------------------------------------------------------------------------------------------------------------

async function check(r: Replay, ended: boolean, events: Event[]): Promise<string[]> {
  const s = r.gh.state, wrong: string[] = [];
  const holds = (ok: boolean, what: string): void => { if (!ok) wrong.push(what); };
  const entries = (await r.db.prepare("SELECT id, pr, sha, state, out_reason, out_evidence FROM train_entries WHERE repo = ? ORDER BY id").all(REPO) as { id: number; pr: number; sha: string; state: string; out_reason: string | null; out_evidence: string | null }[]).map((e) => ({ ...e, id: Number(e.id), pr: Number(e.pr) }));
  const cars = (await r.db.prepare("SELECT id, kind, members, state, end_cause, replaces FROM train_cars WHERE repo = ? ORDER BY created_at, id").all(REPO) as { id: string; kind: string; members: string; state: string; end_cause: string | null; replaces: string | null }[]).map((c) => ({ ...c, members: JSON.parse(c.members) as number[] }));
  const pr = new Map(entries.map((e) => [e.id, e.pr])), outs = entries.filter((e) => e.state === "out"), first = cars.find((c) => c.kind === "train"), culprit = entries.find((e) => e.pr === r.data.culprit)?.id;
  const names = (ids: number[]) => ids.map((id) => `#${pr.get(id)}`).slice(0, 12).join(", ");
  holds(ended, "the train is not empty at the end of the time");
  holds(!events.length && !s.kills.length, `the scenario did not happen in full: ${[...events.map((e) => e.name), ...s.kills.map((k) => `no process was killed at ${k.match}`)].join("; ")}`);
  // The real car's conflicts are in manifests and lockfiles, which a session or the train itself may write.
  holds(outs.length === 1 && outs[0]!.pr === r.data.culprit, `out: ${outs.map((e) => `#${e.pr} (${e.out_reason}: ${e.out_evidence?.slice(0, 80)})`).join("; ") || "nobody"}`);
  const missing = entries.filter((e) => e.id !== culprit && e.state !== "landed");
  holds(!missing.length && entries.length >= r.all.length, `not landed: ${names(missing.map((e) => e.id))} (${missing.length}); ${entries.length} entries for ${r.all.length} PRs`);
  const heirs = cars.filter((c) => c.kind === "train" && c.replaces === first?.id), rest = first?.members.filter((id) => id !== culprit) ?? [];
  if (r.scenario.model.afterMin === null) {
    // Nobody names the culprit, so the car is halved: its parts hold what it held, in its order.
    const all = first?.members ?? [], parts = heirs.flatMap((c) => [c.members]).toSorted((a, b) => all.indexOf(a[0]!) - all.indexOf(b[0]!));
    holds(heirs.length === 2 && JSON.stringify(parts.flat()) === JSON.stringify(all), `the first car was not halved in its order: ${parts.map((x) => x.length).join(" and ")} of ${all.length}`);
  } else {
    holds(heirs.length === 1, `${heirs.length} successors of the first car`);
    holds(JSON.stringify(heirs[0]?.members) === JSON.stringify(rest), `the successor does not hold the others in the same order (${heirs[0]?.members.length} of ${rest.length})`);
    const landed = s.landings[0]?.prs ?? [], late = rest.filter((id) => !landed.includes(pr.get(id)!) && !r.touched.has(pr.get(id)!));
    holds(!!first && late.length === 0, `not in the first landing: ${names(late)} (${late.length})`);
  }
  for (const l of s.landings) holds(!l.wrong.length, `the landing ${l.sha.slice(0, 7)}: ${l.wrong.join(", ")}`);
  const worst = r.reports.toSorted((a, b) => b.trips - a.trips)[0], longest = r.reports.toSorted((a, b) => b.ms - a.ms)[0];
  holds(!r.reports.some((p) => p.error), "a job failed with an error");
  holds((worst?.trips ?? 0) <= 20, `the job with the most database round trips made ${worst?.trips}`);
  r.say("==== summary");
  r.say(`${r.reports.length} jobs; longest: ${longest ? text(longest) : "-"}; most round trips: ${worst ? `${text(worst)} (${sites(worst)})` : "-"}`);
  if (longest) r.say(`  the longest one's git: ${longest.git.slice(0, 6).map(([what, n, ms]) => `${n} ${what} ${(ms / 1000).toFixed(1)} s`).join(", ")}`);
  for (const c of cars) r.say(`  ${c.kind} ${c.id} ${c.state}${c.end_cause ? ` (${c.end_cause})` : ""}${c.replaces ? ` for ${c.replaces}` : ""}: ${c.members.length} PRs`);
  for (const l of s.landings) r.say(`  landed at ${l.at.slice(11, 19)}: ${l.prs.length} PRs (${l.sha.slice(0, 7)})`);
  const asked = new Map((await r.db.prepare("SELECT number, count(*) AS n FROM tasks WHERE repo = ? AND kind = 'conflict' GROUP BY number").all(REPO) as { number: number; n: number }[]).map((t) => [Number(t.number), Number(t.n)]));
  r.say(`conflict sessions: ${[...asked].map(([n, times]) => `#${n}${times > 1 ? ` ${times} times` : ""}`).join(", ") || "none"}`);
  const runs = Object.values(s.runs);
  r.say(`CI runs ${runs.length}, reruns ${runs.reduce((n, x) => n + x.attempts.length - 1, 0)}; model calls ${existsSync(join(r.dir, "asked.json")) ? Object.keys(JSON.parse(readFileSync(join(r.dir, "asked.json"), "utf8")) as object).length : 0}; comments ${s.comments.length}`);
  return wrong;
}

async function main(): Promise<void> {
  const { values: v } = parseArgs({ options: {
    data: { type: "string" }, work: { type: "string" }, scenario: { type: "string", default: "culprit" }, prs: { type: "string" }, workers: { type: "string", default: "2" }, "gh-ms": { type: "string", default: "40" }, "ci-min": { type: "string", default: "27" },
    "lock-min": { type: "string", default: "8" }, "session-min": { type: "string", default: "12" }, "until-min": { type: "string", default: "1440" },
  } });
  assert.ok(v.data && v.work && process.env.AUTOCRAFT_TEST_PG_URL, "run it through run.sh (README.md)");
  const scenario = (await import("./scenarios.ts")).scenarios[v.scenario!];
  assert.ok(scenario, `there is no scenario ${v.scenario}`);
  const data = JSON.parse(readFileSync(join(v.data, "rehearsal.json"), "utf8")) as Data, dir = join(resolve(v.work), `${v.scenario}-${Wall.now().toString(36)}`), began = performance.now();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const o: Options = {
    dir, data, dataDir: resolve(v.data), scenario, prs: Number(v.prs ?? scenario.prs ?? data.members.length), ghMs: Number(v["gh-ms"]), ciMin: Number(v["ci-min"]), lockMin: Number(v["lock-min"]), sessionMin: Number(v["session-min"]), untilMin: Number(v["until-min"]), workers: Number(v.workers),
  };
  const r = await setUp(o), from = Date.now();
  r.say(`replay "${v.scenario}" of ${r.all.length} PRs in ${dir}`);
  const events = scenario.events?.() ?? [], wrong = await check(r, await drive(r, o, events), events);
  r.say(`${wrong.length ? `DOES NOT HOLD:\n  ${wrong.join("\n  ")}` : "everything holds"}\n${Math.round((Date.now() - from) / MIN)} minutes of the clock in ${Math.round((performance.now() - began) / 1000)} s`);
  await r.db.close();
  process.exit(wrong.length ? 1 : 0);
}

// Not awaited: scenarios.ts, which main() loads, imports this module and would wait for it.
if (process.argv[1] === import.meta.filename) void main().catch((e: unknown) => { console.error(e); process.exit(1); });
