// Where levels come from. The model (model.ts) and its callers know only this interface; GitHub's implementation is
// src/remote/permission.ts githubLevels.
import type { Db } from "../db/index.ts";
import type { Level, RepoLevel } from "./model.ts";

/**
 * A live answer: the level, unknown because the source failed, or unread because nothing could ask it. Neither of the last two is a no.
 * `limited`: the source's rate limit held the read back; `notFound`: the source knows no permission of the login.
 */
export type LevelAnswer = { kind: "level"; level: Level } | { kind: "unknown"; why: string; limited?: true } | { kind: "unread"; why: string; limited?: true; notFound?: true };

export interface LevelSource {
  /** What is known of many pairs, by `permKey` (src/data/access), in one read that never asks the backend; with what an operator lowered and the access list's cap. */
  cached(db: Db, pairs: readonly { login: string; repo: string }[]): Promise<Map<string, RepoLevel>>;
  /** Each pair's level as the backend has it now, by `permKey`, without what an operator lowered; the answers refresh the cache in one write. */
  live(db: Db, pairs: readonly { login: string; repo: string }[]): Promise<Map<string, LevelAnswer>>;
}
