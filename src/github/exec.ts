// The one process runner behind every gh and git call (injectable as `Exec`); it reads as the current GitHub identity.
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { readEnvFor } from "./read.ts";
import { markUnsent } from "./unsent.ts";
import { effect } from "../db/effects.ts";

/**
 * `sent: false`: the command failed before any request went out (the app lane could not get its token), so nothing reached GitHub.
 * `signal`: the signal that ended the process (its time limit sends SIGTERM, then SIGKILL); `ms`: how long it ran.
 * `over`: it was ended because it wrote more than `maxOut`; it reads as one that a signal ended, without its output.
 */
export type ExecResult = { code: number; stdout: string; stderr: string; sent?: false; signal?: string; ms?: number; over?: true };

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
/** `maxOut`: bytes of output, stdout and stderr together, past which the process is ended (default EXEC_MAX_OUT). */
/** `graceMs`: how long each step past the limit gets (KILL_GRACE_MS; tests). */
export type ExecOpts = { graceMs?: number; cwd?: string; env?: Record<string, string>; input?: string; replaceEnv?: boolean; inherit?: boolean; timeoutMs?: number; maxOut?: number };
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
/** Half of what one string can hold: a string that grows past its limit throws where nobody can catch it, and the service ends. */
export const EXEC_MAX_OUT = 256 * 1024 * 1024;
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
 * Settles at the latest 2 × KILL_GRACE_MS past the time limit, or past the moment when its output was too long, also when the
 * process cannot be ended (it waits in the kernel on a network volume) or a child it left holds its output open.
 */
const spawned = (cmd: string, args: string[], opts: ExecOpts, env: NodeJS.ProcessEnv | undefined): Promise<ExecResult> => new Promise((resolve, reject) => {
  const started = Date.now();
  const p = spawn(cmd, args, { cwd: opts.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const command = { what: nameOf(cmd, args, opts.cwd), started };
  underWay.add(command);
  const grace = opts.graceMs ?? KILL_GRACE_MS, maxOut = opts.maxOut ?? EXEC_MAX_OUT;
  let stdout = "", stderr = "", size = 0, timers: NodeJS.Timeout[] = [];
  const result = (code: number | null, signal: string | null): ExecResult => (size > maxOut
    ? { code: code || 1, stdout: "", stderr: `${basename(cmd)} wrote more than ${maxOut} bytes`, ms: Date.now() - started, signal: signal ?? "SIGTERM", over: true }
    : { code: code ?? 1, stdout, stderr, ms: Date.now() - started, ...(signal ? { signal } : {}) });
  const endIn = (ms: number): void => {
    for (const t of timers) clearTimeout(t);
    timers = [
      setTimeout(() => p.kill("SIGTERM"), ms),
      setTimeout(() => p.kill("SIGKILL"), ms + grace),
      setTimeout(() => {
        done();
        for (const s of [p.stdin, p.stdout, p.stderr]) s.destroy();
        p.unref();
        // One that exited by itself keeps its own result, with the output so far.
        resolve(result(p.exitCode, p.exitCode === null ? p.signalCode ?? "SIGKILL" : null));
      }, ms + 2 * grace),
    ];
  };
  const done = (): void => { for (const t of timers) clearTimeout(t); underWay.delete(command); };
  /** Whether this part of the output is kept. The first that is too much ends the process. */
  const fits = (d: string): boolean => {
    if (size > maxOut) return false;
    size += Buffer.byteLength(d);
    if (size <= maxOut) return true;
    stdout = stderr = "";
    endIn(0);
    return false;
  };
  endIn(opts.timeoutMs ?? EXEC_TIMEOUT_MS);
  // Decoded over the whole stream: a character may lie across two chunks.
  p.stdout.setEncoding("utf8").on("data", (d: string) => { if (fits(d)) stdout += d; });
  p.stderr.setEncoding("utf8").on("data", (d: string) => { if (fits(d)) stderr += d; });
  p.on("error", (e) => { done(); reject(p.pid === undefined ? markUnsent(e) : e); });
  p.on("close", (code, signal) => { done(); resolve(result(code, signal)); });
  p.stdin.on("error", () => {});
  p.stdin.end(opts.input ?? "");
});
