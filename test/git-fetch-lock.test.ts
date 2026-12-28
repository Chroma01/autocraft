import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exec as realExec, Git, HARDENING, type Exec } from "../src/github/git.ts";
import { FETCH_LOCK, withFileLock } from "../src/github/fetch-lock.ts";

/** A remote whose fetches take a moment and bring the tip as it was when they started, as git's do. */
function fakeRemote(remote: Map<string, string>) {
  const refs = new Map<string, string>();
  const stats = { running: 0, most: 0, fetches: 0 };
  let started!: () => void;
  const firstStarted = new Promise<void>((ok) => (started = ok));
  const exec: Exec = async (_cmd, all) => {
    const args = all.slice(HARDENING.length);
    if (args[0] === "fetch") {
      stats.fetches++;
      stats.most = Math.max(stats.most, ++stats.running);
      const [src, dst] = args.at(-1)!.replace(/^\+/, "").split(":");
      const tip = remote.get(src!)!;
      started();
      await new Promise((ok) => setTimeout(ok, 60));
      refs.set(dst!, tip);
      stats.running--;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "rev-parse" && args[1] !== "--git-dir") {
      const sha = refs.get(args[1]!);
      return sha ? { code: 0, stdout: `${sha}\n`, stderr: "" } : { code: 128, stdout: "", stderr: "unknown revision" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const root = mkdtempSync(join(tmpdir(), "fetch-lock-"));
  // Separate Git objects on one clone directory, as separate job processes would have.
  return { stats, firstStarted, clone: () => new Git(exec, root, "app") };
}

test("fetches into one clone run one at a time, and a fetch the one before it already made is not repeated", async () => {
  const remote = new Map([["refs/pull/7/head", "a".repeat(40)], ["refs/heads/main", "b".repeat(40)]]);
  const { stats, firstStarted, clone } = fakeRemote(remote);

  const pr = clone().fetchPr("org", "app", 7);
  await firstStarted;
  // Both ask for main while the PR fetch runs: one fetch of main serves both.
  const [head, main1, main2] = await Promise.all([pr, clone().fetchBase("org", "app", "main"), clone().fetchBase("org", "app", "main")]);

  assert.equal(stats.most, 1, "no two fetches into the clone overlap");
  assert.equal(head, remote.get("refs/pull/7/head"));
  assert.equal(main1, remote.get("refs/heads/main"));
  assert.equal(main2, remote.get("refs/heads/main"));
  assert.equal(stats.fetches, 2, "the second request for main joins the first");
});

test("a fetch asked for after an identical one started is not skipped: it brings a tip that moved since", async () => {
  const remote = new Map([["refs/heads/main", "b".repeat(40)]]);
  const { stats, firstStarted, clone } = fakeRemote(remote);
  const first = clone().fetchBase("org", "app", "main");
  await firstStarted;
  remote.set("refs/heads/main", "c".repeat(40));
  const [before, after] = await Promise.all([first, clone().fetchBase("org", "app", "main")]);
  assert.equal(before, "b".repeat(40));
  assert.equal(after, "c".repeat(40));
  assert.equal(stats.fetches, 2);
});

test("fetches into a cold clone wait until the first one has set its refs, then run side by side", async () => {
  const root = mkdtempSync(join(tmpdir(), "fetch-lock-")), packs = join(root, "app", "objects", "pack");
  let first = true, warm = false, early = 0, running = 0, most = 0, fetches = 0;
  let packed!: () => void, finish!: () => void, both!: () => void;
  const packHere = new Promise<void>((ok) => (packed = ok)), mayFinish = new Promise<void>((ok) => (finish = ok)), together = new Promise<void>((ok) => (both = ok));
  const refs = join(root, "app", "refs", "x"), commands = new Set<string>();
  const exec: Exec = async (_cmd, all) => {
    const args = all.slice(HARDENING.length);
    commands.add(args[0]!);
    if (args[0] === "cat-file") return { code: 1, stdout: "", stderr: "" };
    if (args[0] !== "fetch") return { code: 0, stdout: "", stderr: "" };
    fetches++;
    if (first) {
      first = false;
      mkdirSync(packs, { recursive: true });
      mkdirSync(refs, { recursive: true });
      // As git does: the pack is in place before the refs are set, and a ref is written to its lock file first.
      writeFileSync(join(packs, "pack-1.pack"), "");
      writeFileSync(join(refs, "a.lock"), `${"a".repeat(40)}\n`);
      packed();
      await mayFinish;
      renameSync(join(refs, "a.lock"), join(refs, "a"));
      warm = true;
    } else {
      if (!warm) early++;
      most = Math.max(most, ++running);
      if (running === 2) both();
      await together;
      running--;
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const fetch = (c: string) => new Git(exec, root, "app").git(["fetch", "url", `+${c.repeat(40)}:refs/x/${c}`]);
  const one = fetch("a");
  await packHere;
  const rest = [fetch("b"), fetch("c")];
  // Several looks of the waiting fetches at the clone.
  await new Promise((ok) => setTimeout(ok, 1_000));
  finish();
  await Promise.all([one, ...rest]);
  assert.equal(early, 0, "no other fetch starts before the refs are set");
  assert.equal(most, 2, "once the clone is warm the waiting fetches do not queue behind each other");
  assert.equal(fetches, 3);
  assert.deepEqual([...commands].sort(), ["cat-file", "fetch"], "looking whether the clone is warm starts no git process");
});

test("a clone whose refs are all packed is warm: its fetches run side by side", async () => {
  const { stats, clone } = fakeRemote(new Map([["refs/heads/main", "b".repeat(40)]]));
  const { dir } = clone();
  mkdirSync(join(dir, "objects", "pack"), { recursive: true });
  writeFileSync(join(dir, "objects", "pack", "pack-1.pack"), "");
  writeFileSync(join(dir, "packed-refs"), `# pack-refs with: peeled fully-peeled sorted\n${"a".repeat(40)} refs/batch/main\n`);
  await Promise.all([clone().fetchBase("org", "app", "main"), clone().fetchBase("org", "app", "main")]);
  assert.equal(stats.most, 2);
});

test("a clone left behind by a killed git is completed and its leftover lock files cleared, while a live lock is kept", async () => {
  const root = mkdtempSync(join(tmpdir(), "fetch-lock-"));
  const g = new Git(realExec, root, "app");
  // A first init cut short: HEAD and the object and ref directories, no config.
  mkdirSync(join(g.dir, "objects"), { recursive: true });
  mkdirSync(join(g.dir, "refs"), { recursive: true });
  writeFileSync(join(g.dir, "HEAD"), "ref: refs/heads/main\n");
  await g.init();
  assert.match(readFileSync(join(g.dir, "config"), "utf8"), /bare = true/);

  const tree = (await g.must(["mktree"])).trim();
  const who = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const commit = (await g.must(["commit-tree", tree, "-m", "c"], { env: who })).trim();
  mkdirSync(join(g.dir, "refs", "heads"), { recursive: true });
  const lock = join(g.dir, "refs", "heads", "x.lock");
  writeFileSync(lock, "");
  assert.notEqual((await g.git(["update-ref", "refs/heads/x", commit])).code, 0, "a fresh lock is another git's: kept");
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  await g.must(["update-ref", "refs/heads/x", commit]);
  assert.equal((await g.must(["rev-parse", "refs/heads/x"])).trim(), commit);
});

test("an abort ends the wait for a lock another process holds, and the work runs without it", async () => {
  const root = mkdtempSync(join(tmpdir(), "fetch-lock-"));
  const path = join(root, FETCH_LOCK);
  writeFileSync(path, "another process");
  const ctl = new AbortController();
  const started = Date.now();
  setTimeout(() => ctl.abort(), 150);
  const held = await withFileLock(path, async (h) => h, { signal: ctl.signal });
  assert.equal(held, false);
  assert.ok(Date.now() - started < 5_000, "it did not wait out the 60 s");
  assert.equal(readFileSync(path, "utf8"), "another process", "the other holder's lock is untouched");
  // Already aborted: no wait at all.
  assert.equal(await withFileLock(path, async (h) => h, { signal: ctl.signal }), false);
});

test("a failing `needless` probe does not end the wait for a lock another process holds", async () => {
  const root = mkdtempSync(join(tmpdir(), "fetch-lock-"));
  const path = join(root, FETCH_LOCK);
  writeFileSync(path, "another process");
  let asked = 0;
  const needless = async (): Promise<boolean> => {
    if (++asked <= 2) throw new Error("spawn EAGAIN");
    return true;
  };
  const held = await withFileLock(path, async (h) => h, { needless, pollMs: 10 });
  assert.equal(held, false);
  assert.equal(asked, 3, "the two failed probes were looked past; the answer after them ended the wait");
});
