// AutoCraft's own repo permissions: a person's level on a repo, the named permissions and the level each needs. Code asks for a
// permission, never for a level, a role or a word of the git backend. Levels come from a source (source.ts); an operator may lower
// one person's level on one repo (src/data/access/limits.ts). Pure: nothing here knows where a level comes from.

/** From least to most. */
export const LEVELS = ["none", "read", "write"] as const;
export type Level = (typeof LEVELS)[number];
/** The levels an operator may lower a person to. */
export type LoweredLevel = Exclude<Level, "write">;

export const atLeast = (have: Level, need: Level): boolean => LEVELS.indexOf(have) >= LEVELS.indexOf(need);

/** Every repo permission and the level it needs. */
export const REPO_PERMISSIONS = {
  /** The repo and its items. Everyone signed in sees a public repo, whatever their level. */
  see: "read",
  /** Commands, answers, approvals and starts on the repo's items, and the control of its jobs. */
  act: "write",
  /** The repo's switches, trusted users, build settings, guidance and review instructions. */
  settings: "write",
  /** Prompts, transcripts, job logs and errors, notes, security scans and quiet pull requests, and the repo's audit rows. */
  internals: "write",
  /** Agent workspaces and builds on the repo. */
  workspace: "write",
  /** The person's Task Runners take model calls that name the repo. */
  takeCalls: "write",
  /** The person's comments and reviews count as a maintainer's on the repo. */
  direct: "write",
} as const satisfies Record<string, Level>;
export type RepoPermission = keyof typeof REPO_PERMISSIONS;

/** Every permission that names no repo, and who holds it: an operator, or anyone who may write to at least one tracked repo. */
export const INSTANCE_PERMISSIONS = {
  accounts: "operator",
  accessList: "operator",
  limits: "operator",
  globalSwitches: "operator",
  basePrompts: "operator",
  /** Audit rows that name no repo. */
  instanceAudit: "operator",
  /** Agent tokens, CLI logins and Task Runners. */
  credentials: "writer",
  /** Health, stats and queue counts that name no repo. */
  aggregates: "writer",
} as const satisfies Record<string, "operator" | "writer">;
export type InstancePermission = keyof typeof INSTANCE_PERMISSIONS;

/** Whether a person holds an instance permission; `writes`: they may write to at least one tracked repo. */
export const holdsInstance = (who: { operator: boolean; writes: boolean }, p: InstancePermission): boolean =>
  who.operator || (INSTANCE_PERMISSIONS[p] === "writer" && who.writes);

/**
 * What is known of a person's level on a repo: the source's last answer (null: never read) and the level an operator lowered them to.
 * `cap`: the most the access list leaves them on every repo, from the readers that look there (src/data/access loadPermissions).
 */
export type RepoLevel = { source: { level: Level; checkedAt: string } | null; lowered: LoweredLevel | null; cap?: LoweredLevel };

/** The lower of the two. */
export const capped = (level: Level, lowered: LoweredLevel | null | undefined): Level => (lowered && !atLeast(lowered, level) ? lowered : level);

/** Whether the lowering alone refuses the permission, whatever the source says. */
export const loweredBelow = (lowered: LoweredLevel | null | undefined, p: RepoPermission): boolean => !!lowered && !atLeast(lowered, REPO_PERMISSIONS[p]);

/** Whether an operator's decision alone refuses the permission, whatever the source says: the lowering on the repo or the access list's cap. */
export const refusedByOperator = (l: Pick<RepoLevel, "lowered" | "cap"> | null | undefined, p: RepoPermission): boolean => loweredBelow(l?.lowered, p) || loweredBelow(l?.cap, p);

/** "unknown" is neither: the source has not answered, or too long ago. */
export type Answer = "yes" | "no" | "unknown";

/** Whether the person holds the permission. The source's answer counts while it is younger than `yesMs` (a yes) or `noMs` (a no); an operator's lowering or cap always does. */
export function answerOf(l: RepoLevel | null | undefined, p: RepoPermission, o: { yesMs: number; noMs: number; now: number }): Answer {
  if (refusedByOperator(l, p)) return "no";
  if (!l?.source) return "unknown";
  const yes = atLeast(l.source.level, REPO_PERMISSIONS[p]);
  if (!(o.now - Date.parse(l.source.checkedAt) < (yes ? o.yesMs : o.noMs))) return "unknown";
  return yes ? "yes" : "no";
}

/** answerOf for the source's last answer, however old. */
export const lastAnswer = (l: RepoLevel | null | undefined, p: RepoPermission): Answer => answerOf(l, p, { yesMs: Infinity, noMs: Infinity, now: 0 });
