// The outside of the merge train as the service runs it: its reads (World), its writes (Act), and whether GitHub wants a car up to date.
import type { Db } from "../db/index.ts";
import { fixupDir } from "../github/git.ts";
import { pipelineActor } from "../github/pipeline-account.ts";
import type { Querier } from "../mirror.ts";
import { ghRepo } from "../owners.ts";
import { BatchGit } from "../merge/batch-git.ts";
import { recalledRequired } from "../merge/required-checks.ts";
import { githubCarCi } from "../merge/train/ci.ts";
import { defaultTrainDeps } from "../merge/train/pass.ts";
import { actOf, type Runs } from "./act.ts";
import { partsQuery, type Reach } from "./ask.ts";
import { known, TrainGit, unknown } from "./git.ts";
import type { Act, World } from "./io.ts";
import type { Answer } from "./types.ts";
import { worldOf } from "./world.ts";

export type Parts = {
  world: World; act: Act; now(): number;
  /** Whether the repo's rules ask for branches that are up to date with the default branch. Unknown when they cannot be read. */
  strict(db: Db, repo: string, branch: string): Promise<Answer<boolean>>;
};

/** The builds and model calls under way in this process, which outlive the pass that started them. */
const runs: Runs = new Set();
/** Every commit of the train carries this name: it is read once, since another name would make other commits. */
const people = new Map<string, { name: string; email: string }>();

/** Throws while the repo cannot be run by the new train: then its engine cannot be set, and a pass of it does nothing. */
export async function serviceParts(db: Db, repo: string): Promise<Parts> {
  const deps = await defaultTrainDeps();
  const { name, email } = people.get(repo) ?? await pipelineActor(db, repo, deps.exec);
  people.set(repo, { name, email });
  const log = (line: string) => console.log(line);
  const reach: Reach = { db, exec: deps.exec, querier: deps.querier, log, now: () => Date.now(), git: new TrainGit(new BatchGit(deps.exec, fixupDir(), repo), repo, { name, email }) };
  return {
    world: worldOf(reach), act: actOf({ reach, runs }), now: () => Date.now(),
    strict: async (at, name, branch) => {
      try {
        await githubCarCi(at, deps, { branch }).upToDate!(name);
        // upToDate says yes, or what it read before, where nothing could be read; the reading it keeps tells these apart.
        const read = recalledRequired(name);
        return read?.strictRead && read.strict !== null ? known(read.strict) : unknown("the rules of the default branch could not be read");
      } catch (error) {
        return unknown(error);
      }
    },
  };
}

type Rule = { type?: string; parameters?: { allowedMergeMethods?: string[] | null } | null } | null;
type Merging = { allowed?: boolean; branch?: { refUpdateRule?: { requiresLinearHistory?: boolean } | null; rules?: { totalCount?: number; nodes?: Rule[] } | null } | null };

/** Whether the default branch takes merge commits, by the repo's settings, its rulesets and its branch protection. A car lands in no other way. */
export async function mergeCommitsAllowed(repo: string, querier?: Querier): Promise<Answer<boolean>> {
  try {
    const query = partsQuery([["allowed", "mergeCommitAllowed"], ["branch", "defaultBranchRef { refUpdateRule { requiresLinearHistory } rules(first: 100) { totalCount nodes { type parameters { ... on PullRequestParameters { allowedMergeMethods } } } } }"]]);
    const { repository } = (await (querier ?? (await defaultTrainDeps()).querier).query(query, { ...ghRepo(repo) })) as { repository?: Merging | null };
    const { refUpdateRule: classic, rules } = repository?.branch ?? {};
    const linear = classic === null ? false : classic?.requiresLinearHistory;
    const says = [repository?.allowed, linear === undefined ? undefined : !linear, ...(rules?.nodes ?? []).map((rule) =>
      rule?.type === "PULL_REQUEST" ? rule.parameters?.allowedMergeMethods?.includes("MERGE") : rule?.type && rule.type !== "REQUIRED_LINEAR_HISTORY")];
    if (says.includes(false)) return known(false);
    return says.every((one) => one === true) && rules?.nodes?.length === rules?.totalCount && rules?.nodes ? known(true) : unknown("GitHub's answer on the repo's rules is not complete");
  } catch (error) {
    return unknown(error);
  }
}
