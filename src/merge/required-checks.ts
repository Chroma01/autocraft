// The checks each repo's default branch requires (its rules and branch protection), and whether they must have run on a branch that
// is up to date with it, as the merge train last read them from GitHub (src/merge/train/ci.ts rulesOf). Process memory: a process
// that has not read them has none.

/** How long a reading serves the train before it reads the rules again: rules change rarely. */
export const REQUIRED_KEEP_MS = 10 * 60_000;

/**
 * `names`: the required checks, null when GitHub could not be read then. `strict`: the rules require branches to be up to date
 * before merging (a ruleset's strict required-checks policy, or classic protection's `strict`), read as false when not readable.
 */
export type RequiredReading = { at: number; names: Set<string> | null; strict: boolean };

const memo = new Map<string, RequiredReading>();

/** The newest reading of `repo`'s required checks. */
export function recalledRequired(repo: string): RequiredReading | undefined {
  return memo.get(repo);
}

export function rememberRequired(repo: string, at: number, names: Set<string> | null, strict = false): void {
  memo.set(repo, { at, names, strict });
}
