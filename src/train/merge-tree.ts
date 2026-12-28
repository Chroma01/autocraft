// Merges in memory by one `git merge-tree --stdin` process. It keeps the history it has read, which a git started anew for each merge
// reads again: in a repository the size of photocraft a merge takes about 10 ms instead of seconds.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { effect } from "../db/effects.ts";
import { EXEC_TIMEOUT_MS } from "../github/exec.ts";
import { GIT_ENV, gitDirEnv, HARDENING } from "../github/git.ts";

export type Merge = { tree: string; clean: boolean; /** Mode, blob, stage and path of each conflicting version. */ files: { mode: string; blob: string; stage: string; path: string }[] };

export const hash = (...parts: string[]): string => createHash("sha256").update(parts.join("\0")).digest("hex");

/** One `git merge-tree --stdin` process, asked one merge at a time. */
export class Merger {
  private child: ChildProcessWithoutNullStreams | null = null;
  private out = "";
  private err = "";
  private settle: ((end: Error | null) => void) | null = null;
  private readonly dir: string;
  private readonly command: string;
  constructor(dir: string, command: string) {
    this.dir = dir;
    this.command = command;
  }

  private start(): ChildProcessWithoutNullStreams {
    effect("process", "git merge-tree");
    // git before 2.50 keeps an answer in its buffer until its input ends, so its output is made unbuffered.
    const [command, ...before] = process.platform === "linux" ? ["stdbuf", "-o0", this.command] : [this.command];
    const child = spawn(command!, [...before, ...HARDENING, "merge-tree", "--stdin", "--no-messages", "-z"], { cwd: this.dir, env: { ...process.env, ...GIT_ENV, ...gitDirEnv(this.dir) } });
    [this.child, this.out, this.err] = [child, "", ""];
    // An answer ends with an empty field, and no other field is empty.
    child.stdout.setEncoding("utf8").on("data", (text: string) => { this.out += text; if (this.out.endsWith("\0\0")) this.settle?.(null); });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { this.err = (this.err + text).slice(-4000); });
    child.stdin.on("error", () => {});
    const ended = (how: string) => { if (this.child === child) this.child = null; this.settle?.(new Error(`git merge-tree ${how}: ${this.err.trim() || "no output"}`)); };
    child.on("error", (error) => ended(error.message));
    child.on("close", (code, signal) => ended(signal ? `was killed by ${signal}` : `ended with ${code}`));
    return child;
  }

  async merge(onto: string, sha: string): Promise<Merge> {
    const child = this.child ?? this.start();
    this.out = "";
    const limit = setTimeout(() => child.kill("SIGKILL"), EXEC_TIMEOUT_MS);
    try {
      await new Promise<void>((resolve, reject) => {
        this.settle = (error) => (error ? reject(error) : resolve());
        child.stdin.write(`${onto} ${sha}\n`);
      });
    } finally {
      clearTimeout(limit);
      this.settle = null;
    }
    const [clean, tree, ...rest] = this.out.split("\0").slice(0, -2);
    if (!/^[01]$/.test(clean ?? "") || !/^[0-9a-f]{40,64}$/.test(tree ?? "")) throw new Error("git merge-tree gave an answer that does not parse");
    const files = rest.map((line) => {
      const found = /^(\d+) ([0-9a-f]+) (\d)\t([^]+)$/.exec(line);
      if (!found) throw new Error("git merge-tree gave an answer that does not parse");
      return { mode: found[1]!, blob: found[2]!, stage: found[3]!, path: found[4]! };
    });
    return { tree: tree!, clean: clean === "1", files };
  }

  close(): void {
    this.child?.kill();
    this.child = null;
  }
}

/** The name of a conflict: its files' versions, or the two commits when git names no file. */
export const keyOf = (merge: Merge, onto: string, sha: string): string =>
  hash(...(merge.files.length ? merge.files.map(({ mode, blob, stage, path }) => `${mode} ${blob} ${stage} ${path}`).toSorted() : [onto, sha]));
export const pathsOf = (merge: Merge): string[] => [...new Set(merge.files.map((file) => file.path))];
