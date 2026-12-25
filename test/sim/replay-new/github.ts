// The GitHub of the replay: what `gh` and GraphQL answer to the merge train, over real bare repositories that stand in for github.com and
// a state file that every process of the replay opens, so a worker that is killed leaves behind what reached GitHub until then. git is
// the real one, with its github.com addresses rewritten to those repositories. A commit's CI fails with the given job logs when the
// commit holds the head of a culprit.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec as spawned, type Exec, type ExecResult } from "../../../src/github/exec.ts";
import type { Querier } from "../../../src/mirror.ts";

export type FailedLog = { job: string; step: string; file: string };
type Pull = { number: number; head: string; state: "OPEN" | "MERGED" | "CLOSED"; updatedAt: string; reviews?: object[] };
type CarPull = { number: number; branch: string; sha: string; state: "OPEN" | "MERGED" | "CLOSED"; createdAt: string; base: string; reopened: number };
type Run = { id: number; sha: string; event: "pull_request" | "push" | "workflow_dispatch"; red: boolean; attempts: { at: string; cancelledAt?: string }[] };
export type State = {
  slug: string; branch: string; login: string; culprits: string[];
  /** Minutes from a run's start to its first failed job and to its end; a rerun of the failed jobs takes `rerunMin`. */
  failMin: number; ciMin: number; rerunMin: number;
  jobs: string[]; logs: FailedLog[];
  /** How long each answer takes, in ms. */
  ghMs: number;
  pulls: Record<string, Pull>; cars: Record<string, CarPull>; runs: Record<string, Run>; next: number;
  /** Answers GitHub still gives from before a change: the head and time it shows for a PR, until the time. */
  stale: Record<string, { head: string; updatedAt: string; until: string }>;
  /** Kills the process at its `at`-th command that matches, once each. */
  kills: { match: string; at: number }[];
  /** Landings, with what was wrong with each. */
  landings: { at: string; sha: string; tip: string; prs: number[]; wrong: string[] }[];
  comments: { pr: number; body: string }[];
};
/** Git processes with their time by subcommand, gh and GraphQL calls, and what this GitHub had no answer for. */
export type Counts = { git: Map<string, { n: number; ms: number }>; gh: number; graphql: number; unknown: string[] };

const WORKFLOW = ".github/workflows/ci.yml";
const FILE = "github.json", MIN = 60_000, IDS = 1000;
const iso = (ms: number): string => new Date(ms).toISOString();
type Job = { id: number; name: string; status: string; conclusion: string | null; started: string; at: string | null };

export class FakeGithub {
  readonly dir: string;
  counts: Counts = { git: new Map(), gh: 0, graphql: 0, unknown: [] };
  private readonly matched = new Map<string, number>();
  constructor(dir: string) { this.dir = dir; }

  get state(): State { return JSON.parse(readFileSync(join(this.dir, FILE), "utf8")) as State; }
  save(s: State): void {
    const tmp = join(this.dir, `${FILE}.${process.pid}`);
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, join(this.dir, FILE));
  }
  change<T>(fn: (s: State) => T): T {
    const lock = join(this.dir, "lock");
    for (let i = 0; ; i++) try { mkdirSync(lock); break; } catch (e) { if (i > 5000) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); }
    try { const s = this.state, r = fn(s); this.save(s); return r; } finally { rmdirSync(lock); }
  }

  /** The bare repository that stands in for `owner/name`. */
  repoDir(slug = this.state.slug): string {
    const own = join(this.dir, "github", `${slug}.git`);
    return existsSync(own) ? own : join(this.dir, "github", `${this.state.slug}.git`);
  }
  git(args: string[], env: Record<string, string> = {}): string {
    return execFileSync("git", ["-c", "safe.bareRepository=all", `--git-dir=${this.repoDir()}`, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 28, env: { ...process.env, ...env } }).trim();
  }
  private try(args: string[]): string | null { try { return this.git(args); } catch { return null; } }
  mainHead(): string { return this.git(["rev-parse", `refs/heads/${this.state.branch}`]); }

  // ---- CI ----

  private startRun(sha: string, event: Run["event"]): void {
    const red = this.state.culprits.some((c) => this.try(["merge-base", "--is-ancestor", c, sha]) !== null);
    this.change((s) => { if (!Object.values(s.runs).some((r) => r.sha === sha && r.event === event)) { const id = s.next++; s.runs[id] = { id, sha, event, red, attempts: [{ at: iso(Date.now()) }] }; } });
  }
  /** The jobs of a run's attempt. A rerun of the failed jobs lists the others with the times they had. */
  private jobsOf(s: State, r: Run, n = r.attempts.length): Job[] {
    const all = [...s.logs.map((l) => ({ name: l.job, bad: r.red })), ...s.jobs.map((name) => ({ name, bad: false }))];
    const attempt = r.attempts[n - 1]!;
    return all.map((j, i): Job => {
      const id = (r.id * 10 + n) * IDS + i;
      if (n > 1) { const had = this.jobsOf(s, r, n - 1)[i]!; if (had.conclusion === "success") return { ...had, id }; }
      const end = Date.parse(attempt.at) + (n > 1 ? s.rerunMin : j.bad ? s.failMin : s.ciMin) * MIN;
      if (attempt.cancelledAt && Date.parse(attempt.cancelledAt) < end) return { id, name: j.name, status: "completed", conclusion: "cancelled", started: attempt.at, at: attempt.cancelledAt };
      if (Date.now() < end) return { id, name: j.name, status: "in_progress", conclusion: null, started: attempt.at, at: null };
      return { id, name: j.name, status: "completed", conclusion: j.bad ? "failure" : "success", started: attempt.at, at: iso(end) };
    });
  }
  private runJson(s: State, r: Run): object {
    const jobs = this.jobsOf(s, r), done = jobs.every((j) => j.status === "completed");
    const conclusion = !done ? null : (["cancelled", "failure"].find((c) => jobs.some((j) => j.conclusion === c)) ?? "success");
    return { id: r.id, name: "CI", event: r.event, path: WORKFLOW, workflow_id: 1, check_suite_id: r.id, status: done ? "completed" : "in_progress", conclusion, head_sha: r.sha, run_attempt: r.attempts.length, created_at: r.attempts[0]!.at, updated_at: iso(Date.now()) };
  }
  /** The next time a job of a run ends after now, or null. */
  nextCi(): number | null {
    const s = this.state, now = Date.now();
    const ends = Object.values(s.runs).flatMap((r) => { const a = r.attempts.at(-1)!, from = Date.parse(a.at); return a.cancelledAt ? [] : (r.attempts.length > 1 ? [s.rerunMin] : r.red ? [s.failMin, s.ciMin] : [s.ciMin]).map((m) => from + m * MIN); });
    return ends.filter((t) => t > now).toSorted((a, b) => a - b)[0] ?? null;
  }

  // ---- git ----

  /** `exec` of the train: git with its addresses rewritten, gh answered here. */
  readonly exec: Exec = async (cmd, args, opts = {}) => {
    this.killAt(`${cmd} ${args.join(" ")}`);
    if (cmd !== "git") { const r = await this.gh(args); this.killAt(`after ${cmd} ${args.join(" ")}`); return r; }
    let sub = 0;
    while (args[sub] === "-c") sub += 2;
    const own = args.map((a) => a.replace(/^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/, (_, slug: string) => this.repoDir(slug)));
    const from = performance.now();
    const r = await spawned("git", ["-c", "protocol.file.allow=always", ...own], { ...opts, env: { ...opts.env, GIT_ALLOW_PROTOCOL: "file" }, ...(opts.replaceEnv ? {} : { inherit: true }) });
    const name = own[sub] ?? "", c = this.counts.git.get(name) ?? { n: 0, ms: 0 };
    this.counts.git.set(name, { n: c.n + 1, ms: c.ms + performance.now() - from });
    this.killAt(`after git ${args.slice(sub).join(" ")}`);
    return r;
  };
  private killAt(line: string): void {
    for (const k of this.state.kills) {
      if (!new RegExp(k.match).test(line)) continue;
      const n = (this.matched.get(k.match) ?? 0) + 1;
      this.matched.set(k.match, n);
      if (n < k.at) continue;
      this.change((s) => { s.kills = s.kills.filter((x) => x.match !== k.match); });
      process.kill(process.pid, "SIGKILL");
    }
  }

  /** Merges a car as GitHub's merge button does, and shows the PRs whose heads it holds as merged. */
  private merge(car: CarPull): ExecResult {
    const s = this.state, main = this.mainHead(), wrong: string[] = [];
    const tree = this.try(["merge-tree", "--write-tree", main, car.sha]);
    if (!tree) return { code: 1, stdout: "", stderr: "gh: Merge conflict (HTTP 405)" };
    const run = Object.values(s.runs).find((r) => r.sha === car.sha && r.event === "pull_request");
    if (!run || this.jobsOf(s, run).some((j) => j.conclusion !== "success")) wrong.push("its CI has not passed");
    if (run?.red) wrong.push("it holds the culprit");
    const who = { GIT_AUTHOR_NAME: "GitHub", GIT_AUTHOR_EMAIL: "noreply@github.com", GIT_COMMITTER_NAME: "GitHub", GIT_COMMITTER_EMAIL: "noreply@github.com" };
    const sha = this.git(["commit-tree", tree.split("\n")[0]!, "-p", main, "-p", car.sha, "-m", `Merge pull request #${car.number}`], who);
    this.moved(sha, { tip: car.sha, wrong });
    return { code: 0, stdout: JSON.stringify({ merged: true, sha }), stderr: "" };
  }
  /** The default branch moves to `sha`. */
  moved(sha: string, landing?: { tip: string; wrong: string[] }): void {
    const held = new Set(this.git(["rev-list", sha, `^${this.mainHead()}`]).split("\n"));
    this.git(["update-ref", `refs/heads/${this.state.branch}`, sha]);
    this.change((s) => {
      const prs = Object.values(s.pulls).filter((p) => p.state === "OPEN" && held.has(p.head));
      for (const p of [...prs, ...Object.values(s.cars).filter((c) => c.state === "OPEN" && held.has(c.sha))]) { p.state = "MERGED"; if ("updatedAt" in p) p.updatedAt = iso(Date.now()); }
      if (landing) s.landings.push({ at: iso(Date.now()), sha, tip: landing.tip, prs: prs.map((p) => p.number), wrong: landing.wrong });
    });
    this.startRun(sha, "push");
  }

  // ---- gh ----

  private async gh(args: string[]): Promise<ExecResult> {
    this.counts.gh++;
    const s = this.state;
    if (s.ghMs) await new Promise((ok) => setTimeout(ok, s.ghMs));
    return this.answer(s, args) ?? (this.counts.unknown.push(args.slice(0, 5).join(" ")), { code: 1, stdout: "", stderr: "HTTP 404: Not Found" });
  }
  private answer(s: State, args: string[]): ExecResult | null {
    const ok = (v: unknown): ExecResult => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify(v), stderr: "" });
    const no = (stderr: string): ExecResult => ({ code: 1, stdout: "", stderr });
    const flag = (name: string): string => args[args.indexOf(name) + 1] ?? "";
    const url = (n: number): string => `https://github.com/${s.slug}/pull/${n}\n`;
    const rerun = (id: string): ExecResult => {
      const r = s.runs[id];
      if (!r) return no("HTTP 404: Not Found");
      if (this.jobsOf(s, r).some((j) => j.status !== "completed")) return no("HTTP 403: This workflow run is already running");
      this.change((x) => { x.runs[id]!.attempts.push({ at: iso(Date.now()) }); });
      return ok("");
    };
    if (args[0] === "run" && args[1] === "rerun") return rerun(args[2]!);
    if (args[0] === "pr" && args[1] === "create") {
      const branch = flag("--head").split(":").at(-1)!, sha = this.try(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
      if (!sha) return no("HTTP 422: Head sha can't be blank");
      if (Object.values(s.cars).some((c) => c.branch === branch && c.state === "OPEN")) return no("a pull request for this branch already exists (HTTP 422)");
      const n = this.change((x) => { const number = x.next++; x.cars[number] = { number, branch, sha, state: "OPEN", createdAt: iso(Date.now()), base: this.mainHead(), reopened: 0 }; return number; });
      this.startRun(sha, "pull_request");
      return ok(url(n));
    }
    if (args[0] === "pr" && args[1] === "close") { this.change((x) => { if (x.cars[args[2]!]) x.cars[args[2]!]!.state = "CLOSED"; }); return ok(url(Number(args[2]))); }
    if (args[0] === "pr" && args[1] === "comment") { this.change((x) => { x.comments.push({ pr: Number(args[2]), body: "" }); }); return ok(url(Number(args[2]))); }
    if (args[0] !== "api") return null;
    const method = args.includes("-X") ? flag("-X") : "GET";
    const path = args.find((a, i) => i > 0 && !a.startsWith("-") && !["-X", "-f", "-F", "--jq", "--input"].includes(args[i - 1]!)) ?? "";
    const of = `repos/${s.slug}`;
    if (path === "user") return ok({ login: s.login, id: 7, node_id: "U_box" });
    if (!path.startsWith(of)) return null;
    const rest = path.slice(of.length);
    if (rest === "") return ok(args.includes(".allow_merge_commit") ? "true" : { full_name: s.slug });
    if (rest.startsWith("/rules/branches/")) return ok([]);
    if (rest.endsWith("/protection/required_status_checks")) return no("gh: Branch not protected (HTTP 404)");
    if (rest === `/git/ref/heads/${s.branch}`) return ok({ object: { sha: this.mainHead() } });
    let m = /^\/git\/refs\/heads\/(\S+)$/.exec(rest);
    if (m && method === "DELETE") {
      if (this.try(["rev-parse", "--verify", "--quiet", `refs/heads/${m[1]}`]) === null) return no("gh: Reference does not exist (HTTP 422)");
      this.git(["update-ref", "-d", `refs/heads/${m[1]}`]);
      this.change((x) => { for (const c of Object.values(x.cars)) if (c.branch === m![1] && c.state === "OPEN") c.state = "CLOSED"; });
      return ok("");
    }
    m = /^\/compare\/(\w+)\.\.\.(\w+)/.exec(rest);
    if (m) return ok({ status: this.try(["merge-base", "--is-ancestor", m[2]!, m[1]!]) !== null ? "behind" : "diverged" });
    m = /^\/pulls\/(\d+)\/merge$/.exec(rest);
    if (m && method === "PUT") {
      const c = s.cars[m[1]!];
      if (!c || c.state !== "OPEN") return no("gh: Pull Request is not mergeable (HTTP 405)");
      return args.includes(`sha=${c.sha}`) ? this.merge(c) : no("gh: Head branch was modified (HTTP 409)");
    }
    m = /^\/pulls\/(\d+)$/.exec(rest);
    if (m && method === "PATCH") {
      const open = args.includes("state=open");
      this.change((x) => { const car = x.cars[m![1]!]!; car.state = open ? "OPEN" : "CLOSED"; if (open) car.reopened++; });
      if (open) this.startRun(s.cars[m[1]!]!.sha, "pull_request");
      return ok({});
    }
    if (/^\/issues\/\d+\/comments/.test(rest)) return ok("");
    m = /^\/actions\/runs\?head_sha=(\w+)/.exec(rest);
    if (m) { const runs = Object.values(s.runs).filter((r) => r.sha === m![1]); return ok({ total_count: runs.length, workflow_runs: runs.map((r) => this.runJson(s, r)) }); }
    if (rest === `/actions/workflows/${WORKFLOW.split("/").at(-1)}/dispatches` && method === "POST") {
      const sha = this.try(["rev-parse", "--verify", "--quiet", `refs/heads/${args.find((a) => a.startsWith("ref="))?.slice(4)}`]);
      if (!sha) return no("gh: No ref found (HTTP 422)");
      this.startRun(sha, "workflow_dispatch");
      return ok("");
    }
    m = /^\/actions\/runs\/(\d+)$/.exec(rest);
    if (m) return s.runs[m[1]!] ? ok(this.runJson(s, s.runs[m[1]!]!)) : no("HTTP 404: Not Found");
    m = /^\/actions\/runs\/(\d+)\/(cancel|force-cancel|rerun)/.exec(rest);
    if (m) {
      if (m[2] === "rerun") return rerun(m[1]!);
      this.change((x) => { x.runs[m![1]!]!.attempts.at(-1)!.cancelledAt ??= iso(Date.now()); });
      return ok("");
    }
    m = /^\/actions\/jobs\/(\d+)(\/logs)?$/.exec(rest);
    if (m) {
      const run = Math.floor(Number(m[1]) / IDS), i = Number(m[1]) % IDS, r = s.runs[Math.floor(run / 10)];
      const job = r && this.jobsOf(s, r, run % 10)[i], log = s.logs[i];
      if (!job) return no("HTTP 404: Not Found");
      if (m[2]) return ok(job.conclusion === "failure" && log ? readFileSync(log.file, "utf8") : "");
      return ok({ id: job.id, steps: [{ name: "Set up job", conclusion: "success", number: 1, status: "completed" }, { name: log?.step ?? "Run", number: 2, status: job.status, conclusion: job.conclusion, started_at: job.started, completed_at: job.at }] });
    }
    m = /^\/commits\/(\w+)\/check-runs\?.*page=(\d+)$/.exec(rest);
    if (m) {
      const checks = Object.values(s.runs).filter((r) => r.sha === m![1]).flatMap((r) => r.attempts.flatMap((_, n) => this.jobsOf(s, r, n + 1).map((j) => ({
        id: j.id, name: j.name, status: j.status, conclusion: j.conclusion, head_sha: r.sha, started_at: j.started, completed_at: j.at, details_url: `https://github.com/${s.slug}/actions/runs/${r.id}/job/${j.id}`, app: { slug: "github-actions" }, check_suite: { id: r.id },
      }))));
      return ok({ total_count: checks.length, check_runs: checks.slice((Number(m[2]) - 1) * 100, Number(m[2]) * 100) });
    }
    return null;
  }

  // ---- GraphQL ----

  readonly querier: Querier = {
    spent: 0, remaining: 5000,
    query: async (q: string) => {
      this.counts.graphql++;
      const s = this.state;
      if (s.ghMs) await new Promise((ok) => setTimeout(ok, s.ghMs));
      const repository: Record<string, unknown> = {};
      for (const [, alias, what, args] of q.matchAll(/^.*?(\w+): (pullRequests|object|pullRequest|issueOrPullRequest)\(([^)]*)\)/gm)) {
        const p = s.pulls[/number: (\d+)/.exec(args!)?.[1] ?? ""];
        const car = s.cars[/number: (\d+)/.exec(args!)?.[1] ?? ""], past = (n: number) => ({ nodes: n ? [{ __typename: "ReopenedEvent" }] : [] });
        const old = p && s.stale[p.number], now = old && Date.now() < Date.parse(old.until) ? old : p;
        if (what === "object") repository[alias!] = { status: null };
        else if (what === "issueOrPullRequest") repository[alias!] = p ? { __typename: "PullRequest", state: p.state } : null;
        else if (what === "pullRequest") repository[alias!] = p ? { state: p.state, isDraft: false, baseRefName: s.branch, headRefOid: now!.head, updatedAt: now!.updatedAt, asked: { nodes: p.reviews ?? [], pageInfo: { hasNextPage: false } } } : car ? { timelineItems: past(car.reopened) } : null;
        else {
          const branch = /headRefName: "([^"]+)"/.exec(args!)![1];
          repository[alias!] = { nodes: Object.values(s.cars).filter((c) => c.branch === branch).toReversed().map((c) => ({ number: c.number, state: c.state, createdAt: c.createdAt, headRefOid: c.sha, isCrossRepository: false, mergeable: "MERGEABLE", baseRefName: s.branch, baseRefOid: c.base, timelineItems: past(c.reopened), turns: { nodes: [] } })) };
        }
      }
      if (!Object.keys(repository).length) { this.counts.unknown.push(`graphql ${q.replace(/\s+/g, " ").slice(0, 120)}`); throw new Error("the replay has no answer for this query"); }
      return { repository };
    },
  } as unknown as Querier;
}
