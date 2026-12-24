// The merge train's connection to the real GitHub, git and models, for every repository of the service.
import type { Db } from "../db/index.ts";
import { exec, fixupDir } from "../github/git.ts";
import { pipelineActor } from "../github/pipeline-account.ts";
import { githubCarCi } from "../merge/train/ci.ts";
import type { TrainDeps } from "../merge/train/types.ts";
import { BatchGit } from "../merge/batch-git.ts";
import type { Querier } from "../mirror.ts";
import { actOf, type ActDeps } from "./act.ts";
import type { Reach } from "./ask.ts";
import { TrainGit } from "./git.ts";
import type { Rows } from "./io.ts";
import { nothingRead, worldOf } from "./world.ts";

export type Service = { db: Db; querier: Querier; log?: (line: string) => void; notice?: ActDeps["notice"] };

export function connect({ db, querier, log, notice }: Service) {
  // Every commit of the train carries this name, so it is read once: a name that changed would change the commits.
  const people = new Map<string, Awaited<ReturnType<typeof pipelineActor>>>();
  const reachOf = async ({ repo }: Pick<Rows, "repo">): Promise<Reach> => {
    const who = people.get(repo) ?? await pipelineActor(db, repo, exec);
    people.set(repo, who);
    return { db, exec, querier, log, git: new TrainGit(new BatchGit(exec, fixupDir(), repo), repo, { name: who.name, email: who.email }) };
  };
  return {
    act: actOf({ reachOf, ...(notice && { notice }) }),
    world: { read: async (rows: Rows, now: number) => reachOf(rows).then((reach) => worldOf(reach).read(rows, now), (error: unknown) => nothingRead(rows, error)) },
    now: () => Date.now(),
    strict: (_db: Db, repo: string): Promise<boolean> => githubCarCi(db, { exec, querier, now: () => new Date(), root: fixupDir(), mainHead: async () => null } as TrainDeps).upToDate!(repo).catch(() => true),
  };
}
