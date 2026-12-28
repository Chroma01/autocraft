// Which pull request workflows a repo runs, read from the workflow files in its clone: what tells a tip whose CI has not started from
// one of a repo that starts none (ci.ts readAll, tipGreen). No GitHub call: the clone holds the tip and the default branch's head.
import type { Git } from "../../github/git.ts";

export type PrTrigger = "pull_request" | "pull_request_target";

/**
 * The trigger names in lines of workflow files. A comment line, a field of the event (`github.event.pull_request.number`), a longer
 * event name (`pull_request_review`) and a comparison with the event's name (`== 'pull_request'`) are no trigger. Any other mention
 * counts as one, so a trigger in any YAML form is found. Pure.
 */
export function prTriggersIn(text: string): Set<PrTrigger> {
  const out = new Set<PrTrigger>();
  for (const line of text.split("\n")) {
    if (/^\s*#/.test(line)) continue;
    for (const m of line.matchAll(/(?<![\w.]|[!=]=\s*["'])pull_request(_target)?(?![\w.])/g)) out.add(m[1] ? "pull_request_target" : "pull_request");
  }
  return out;
}

/**
 * The pull request triggers of the workflows at any of `commits`; null when git could not read them all. GitHub runs a PR's workflows
 * as they are in the merge of its head and its base, so both are asked for.
 */
export async function prTriggersAt(git: Git, commits: readonly string[]): Promise<Set<PrTrigger> | null> {
  const r = await git.git(["grep", "-h", "-a", "-F", "-e", "pull_request", ...new Set(commits), "--", ".github/workflows/*.yml", ".github/workflows/*.yaml"]);
  // git grep goes on past a file it cannot read, with a line on stderr, and a kill also exits 1.
  if (r.signal || r.stderr.trim() || (r.code !== 0 && r.code !== 1)) return null;
  return prTriggersIn(r.stdout);
}
