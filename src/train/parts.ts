// The outside of the merge train as the service runs it: its reads (World), its writes (Act), and whether GitHub wants a car up to date.
import type { Db } from "../db/index.ts";
import { fixupDir } from "../github/git.ts";
import { pipelineActor } from "../github/pipeline-account.ts";
import { BatchGit } from "../merge/batch-git.ts";
import { recalledRequired } from "../merge/required-checks.ts";
import { githubCarCi } from "../merge/train/ci.ts";
import { defaultTrainDeps } from "../merge/train/pass.ts";
import { actOf, type Runs } from "./act.ts";
import type { Reach } from "./ask.ts";
import { known, TrainGit, unknown } from "./git.ts";
import type { Act, World } from "./io.ts";
import type { Answer } from "./types.ts";
import { worldOf } from "./world.ts";

export type Parts = {
  world: World; act: Act; now(): number;
  /** Whether the repo's rules ask for branches that are up to date with the default branch. Unknown when they cannot be read. */
  strict(db: Db, repo: string): Promise<Answer<boolean>>;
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
    strict: async (at, name) => {
      try {
        await githubCarCi(at, deps).upToDate!(name);
        // upToDate says yes where nothing could be read; the reading it keeps tells the two apart.
        const strict = recalledRequired(name)?.strict;
        return typeof strict === "boolean" ? known(strict) : unknown("the rules of the default branch could not be read");
      } catch (error) {
        return unknown(error);
      }
    },
  };
}
