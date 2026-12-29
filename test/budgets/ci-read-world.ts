// PRs of several repos whose CI ended, and the GitHub that says so: the world of a CI read job (ci-read.test.ts, job-worlds.ts).
import { installFactsDeps } from "../../src/item/facts.ts";
import type { Querier } from "../../src/mirror.ts";
import { putRepos } from "../helpers/repos.ts";
import { T0, world } from "../world-db.ts";

export const REPOS = ["app", "app2", "app3", "app4"];
export const headOf = (n: number): string => `${n}`.padEnd(40, "a");

/** With the facts loaded in one query, as production has them: PRs 1..k spread over REPOS, each approved and waiting for the CI at its head, last read long ago while it was pending. */
export async function waiting(k: number) {
  const w = await (await world()).repo();
  installFactsDeps({ sensitive: async () => ({ reasons: [], mergeBase: "b".repeat(40) }), readHead: async () => ({ kind: "skip", why: "not read in this test" }), oneQuery: true });
  await putRepos(w.db, REPOS.map((name) => ({ name, visibility: "public", default_branch: "main" })));
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  for (const r of REPOS.slice(1)) await w.db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 1)").run(r, T0);
  for (let i = 1; i <= k; i++) {
    const repo = REPOS[i % REPOS.length]!;
    await w.pr(i, { head: headOf(i), ci: "pending", mergeable: "UNKNOWN" });
    await w.db.prepare("UPDATE items SET base_ref = 'main', ci_state = 'SUCCESS', repo = ? WHERE number = ?").run(repo, i);
    await w.db.prepare("UPDATE pr_checks SET repo = ? WHERE number = ?").run(repo, i);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, seen_head, wait_kind, wait_ref, wait_since, wait_detail, updated_at)
      VALUES (?, ?, 'pr', 'waiting', 'merge', 'op', ?, 'github', ?, ?, 'ci', ?, ?, ?, ?)`).run(repo, i, T0, headOf(i), headOf(i), `head:${headOf(i)}`, T0, JSON.stringify({ head: headOf(i), running: 1, total: 1 }), T0);
  }
  return w;
}

/** GitHub: every PR asked for is green at its head; `mergeable` says its state. */
export function github(mergeable: () => string): Querier {
  return { spent: 0, remaining: 5000, query: async (text: string) => {
    const data: Record<string, unknown> = { rateLimit: { cost: 1, remaining: 5000, resetAt: new Date(Date.now() + 3_600_000).toISOString() } };
    for (const [, alias, body] of text.matchAll(/(a\d+): repository\([^)]*\) \{([\s\S]*?)(?=a\d+: repository\(|$)/g))
      data[alias!] = Object.fromEntries([...body!.matchAll(/pr(\d+): pullRequest/g)].map(([, n]) => [`pr${n}`, {
        number: Number(n), state: "OPEN", isDraft: false, headRefOid: headOf(Number(n)), mergeable: mergeable(), mergeStateStatus: "CLEAN", maintainerCanModify: true, isCrossRepository: false,
        commits: { nodes: [{ commit: { oid: headOf(Number(n)), checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", checkSuite: null }] } } } }] },
      }]));
    return data;
  } } as unknown as Querier;
}
