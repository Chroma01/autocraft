// The one process runner behind every gh and git call (injectable as `Exec`); it reads as the current GitHub identity.
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { readEnvFor } from "./read.ts";
import { markUnsent } from "./unsent.ts";
import { effect } from "../db/effects.ts";

/**
 * `sent: false`: the command failed before any request went out (the app lane could not get its token), so nothing reached GitHub.
 * `signal`: the signal that ended the process (its time limit sends SIGTERM, then SIGKILL); `ms`: how long it ran.
 */
export type ExecResult = { code: number; stdout: string; stderr: string; sent?: false; signal?: string; ms?: number };

/** Why a command failed, for an error message: its last stderr line, and the exit code, signal and run time when stderr says nothing or a signal ended it. */
export function failReason(r: ExecResult): string {
  const last = r.stderr.trim().split("\n").filter((l) => l.trim()).pop() ?? "";
  const secs = r.ms === undefined ? "" : `, ${Math.round(r.ms / 1000)} s`;
  if (r.signal) return `${last ? `${last}; ` : ""}killed by ${r.signal}${secs}`;
  return last || `exit ${r.code} with no output${secs}`;
}
/** `replaceEnv`: `env` is the child's whole environment, not an addition to this process's (the app lane, which must not inherit the box account's tokens). */
/** `inherit`: run with this process's own environment and the box account's login, never the app's read token (the security-advisory writes, the pipeline account lookup). */
/** `timeoutMs`: when the process is ended with SIGTERM (default EXEC_TIMEOUT_MS). */
/** `graceMs`: how long each step past the limit gets (KILL_GRACE_MS; tests). */
export type ExecOpts = { graceMs?: number; cwd?: string; env?: Record<string, string>; input?: string; replaceEnv?: boolean; inherit?: boolean; timeoutMs?: number };
/** How long a command past its limit gets to end on SIGTERM before SIGKILL, and then to be gone before its caller goes on without it. */
const KILL_GRACE_MS = 10_000;

/** The commands under way in this process, for a report of what a stalled piece of work waits on. */
const underWay = new Set<{ what: string; started: number }>();
/** The commands that have run for at least `minMs`, longest first, as "git fetch in photocraft (312 s)". */
export function longCommands(minMs = 10_000, now = Date.now()): string[] {
  return [...underWay].filter((c) => now - c.started >= minMs).sort((a, b) => a.started - b.started).map((c) => `${c.what} (${Math.round((now - c.started) / 1000)} s)`);
}
/** The command and its subcommand (git's after its `-c` settings), with the directory it runs in; never its other arguments. */
function nameOf(cmd: string, args: readonly string[], cwd?: string): string {
  let i = 0;
  while (args[i] === "-c") i += 2;
  return `${cmd} ${args[i] ?? ""}${cwd ? ` in ${basename(cwd)}` : ""}`;
}

/** How long a command may run before it is ended. Network git commands get NETWORK_GIT_TIMEOUT_MS (git.ts). */
export const EXEC_TIMEOUT_MS = 300_000;
/** Runs a command; resolves with its exit code, rejects only when it can't be started. */
export type Exec = (cmd: string, args: string[], opts?: ExecOpts) => Promise<ExecResult>;

export const exec: Exec = async (cmd, args, opts = {}) => {
  effect("process", `${cmd} ${args[0] ?? ""}`);
  // A command that brings its own whole environment (a write lane) or asks to inherit keeps it. Any other gh command and
  // the network reads of git (fetch, ls-remote, clone, pull) read as the current identity: the app's installation token
  // under `app`, the inherited login under `box`. Local git commands and pushes get no token.
  const read = opts.replaceEnv || opts.inherit ? undefined : await readEnvFor(cmd, args).catch((e) => { throw markUnsent(e); });
  const env = opts.replaceEnv ? opts.env : { ...(read ?? process.env), ...opts.env };
  return spawned(cmd, args, opts, env);
};

/**
 * Settles at the latest 2 × KILL_GRACE_MS past the time limit, also when the process cannot be ended (it waits in the kernel on a
 * network volume) or a child it left holds its output open.
 */
const spawned = (cmd: string, args: string[], opts: ExecOpts, env: NodeJS.ProcessEnv | undefined): Promise<ExecResult> => new Promise((resolve, reject) => {
  const started = Date.now();
  const p = spawn(cmd, args, { cwd: opts.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const command = { what: nameOf(cmd, args, opts.cwd), started };
  underWay.add(command);
  const limit = opts.timeoutMs ?? EXEC_TIMEOUT_MS, grace = opts.graceMs ?? KILL_GRACE_MS;
  const timers = [
    setTimeout(() => p.kill("SIGTERM"), limit),
    setTimeout(() => p.kill("SIGKILL"), limit + grace),
    setTimeout(() => {
      done();
      for (const s of [p.stdin, p.stdout, p.stderr]) s.destroy();
      p.unref();
      // One that exited by itself keeps its own result, with the output so far.
      resolve({ code: p.exitCode ?? 1, stdout, stderr, ms: Date.now() - started, ...(p.exitCode === null ? { signal: p.signalCode ?? "SIGKILL" } : {}) });
    }, limit + 2 * grace),
  ];
  const done = (): void => { for (const t of timers) clearTimeout(t); underWay.delete(command); };
  let stdout = "", stderr = "";
  p.stdout.on("data", (d) => (stdout += d));
  p.stderr.on("data", (d) => (stderr += d));
  p.on("error", (e) => { done(); reject(p.pid === undefined ? markUnsent(e) : e); });
  p.on("close", (code, signal) => { done(); resolve({ code: code ?? 1, stdout, stderr, ms: Date.now() - started, ...(signal ? { signal } : {}) }); });
  p.stdin.on("error", () => {});
  p.stdin.end(opts.input ?? "");
});
