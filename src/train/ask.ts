// How the train asks GitHub: each answer is known, refused or unknown.
import type { Db } from "../db/index.ts";
import { failReason, type Exec, type ExecResult } from "../github/exec.ts";
import type { Querier } from "../mirror.ts";
import { ghRepo, slugOf } from "../owners.ts";
import type { PermissionFn } from "../remote/permission.ts";
import { known, refused, unknown, type TrainGit } from "./git.ts";
import type { Answer } from "./types.ts";

/** What world and act reach GitHub and git by. */
export type Reach = { db: Db; exec: Exec; querier: Querier; git: TrainGit; permission?: PermissionFn; log?: (line: string) => void; /** The time when a question is asked. Missing: that of the step. */ now?: () => number };

/** What gh's own result says: only GitHub's word on this request is a refusal; a limit, a server error or a broken line is no answer. */
export function saidNo(result: ExecResult): Answer<never> {
  const text = `${result.stderr} ${result.stdout}`;
  const status = Number(/HTTP (\d{3})/.exec(text)?.[1]);
  const clear = !result.signal && result.sent !== false && [401, 403, 404, 405, 409, 410, 422].includes(status) && !/rate limit|abuse|secondary|retry-after|timed? ?out|<html/i.test(text);
  const why = `${status ? `HTTP ${status}: ` : ""}${failReason(result)}`;
  return clear ? refused(why.slice(0, 300)) : unknown(why);
}

export async function api<T extends object>({ exec }: Reach, path: string): Promise<Answer<T>> {
  try {
    const result = await exec("gh", ["api", path]);
    if (result.code !== 0 || result.signal) return saidNo(result);
    const body: unknown = JSON.parse(result.stdout);
    return body && typeof body === "object" ? known(body as T) : unknown("GitHub's answer is empty");
  } catch (error) {
    return unknown(error);
  }
}

/** Every row of a list GitHub counts: a list shorter than its count is no answer. */
export async function apiAll<T>(reach: Reach, path: string, field: string): Promise<Answer<T[]>> {
  const rows: T[] = [];
  for (let page = 1; ; page++) {
    const got = await api<Record<string, unknown>>(reach, `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (got.is !== "known") return got;
    const [some, count] = [got.value[field], got.value["total_count"]];
    if (!Array.isArray(some) || typeof count !== "number") return unknown(`GitHub's ${field} are missing in its answer`);
    rows.push(...(some as T[]));
    if (rows.length >= count) return known(rows);
    if (!some.length) return unknown(`GitHub gave ${rows.length} of ${count} ${field}`);
  }
}

export const partsQuery = (parts: readonly (readonly [string, string])[]): string =>
  `query($owner: String!, $name: String!) { rateLimit { cost remaining resetAt } repository(owner: $owner, name: $name) { ${parts.map(([alias, part]) => `${alias}: ${part}`).join("\n")} } }`;

/**
 * The parts of one repository, by alias, in queries of `size` parts. A part GitHub leaves out or a query it does not answer is unknown.
 * One part that GitHub cannot find fails its whole query, so the query is then asked in halves.
 */
export async function graph<T>(reach: Reach, parts: ReadonlyMap<string, string>, size = 50): Promise<Map<string, Answer<T>>> {
  const answers = new Map<string, Answer<T>>();
  const ask = async (some: [string, string][]): Promise<void> => {
    try {
      const data = (await reach.querier.query(partsQuery(some), { ...ghRepo(reach.git.repo) })) as { repository?: Record<string, T | null> | null };
      for (const [alias] of some) {
        const value = data?.repository?.[alias];
        answers.set(alias, value === undefined || value === null ? unknown(`GitHub's answer has no ${alias}`) : known(value));
      }
    } catch (error) {
      if (some.length > 1 && (error as { type?: string }).type === "NOT_FOUND") {
        const half = some.length >> 1;
        await Promise.all([ask(some.slice(0, half)), ask(some.slice(half))]);
      } else for (const [alias] of some) answers.set(alias, unknown(error));
    }
  };
  const all = [...parts];
  await Promise.all(Array.from({ length: Math.ceil(all.length / size) }, (_, i) => ask(all.slice(i * size, (i + 1) * size))));
  return answers;
}

export const repoPath = (reach: Reach, path: string): string => `repos/${slugOf(reach.git.repo)}/${path}`;
