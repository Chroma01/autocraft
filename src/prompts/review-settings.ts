// A repository's review settings (prompt id repo.review, scope = the repo, in prompt_revisions): the maintainers' review
// instructions, added to the review prompts only, and the post options the review layout honours (src/task/kinds/review.ts).
// Stored as JSON {"instructions", "format"} with the defaults left out, so a repo without settings has none. The harness keeps
// what no setting changes: the report format with file:line for each finding, the cleaning of posted text, the note naming the
// model, the closing Recommendation line, and the merge and fix decisions. No Node imports: the dashboard's mock reads it.

/** The prompt id of a repository's review settings in the revisions (its scope is the repo). */
export const REVIEW_SETTINGS_ID = "repo.review";

export type Severity = "low" | "medium" | "high";

/**
 * How a review is posted. `inline`: findings on lines of the PR's diff become inline comments (off: every finding is in the
 * review's body). `suggestions`: a finding's suggested change is posted. `minSeverity`: the lowest severity of a non-blocking
 * finding that is posted (a blocking one always is; one without a severity counts as medium); the others are counted in one
 * line. `checked`: the folded account of what the reviewer checked is posted.
 */
export type ReviewFormat = { inline: boolean; suggestions: boolean; minSeverity: Severity; checked: boolean };

export const DEFAULT_REVIEW_FORMAT: ReviewFormat = { inline: true, suggestions: true, minSeverity: "low", checked: true };

export type ReviewSettings = { instructions: string; format: ReviewFormat };

export const NO_REVIEW_SETTINGS: ReviewSettings = { instructions: "", format: DEFAULT_REVIEW_FORMAT };

export const SEVERITIES: readonly Severity[] = ["low", "medium", "high"];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The problems of a stored body's shape, [] when it reads: only the known keys, each of its type. */
export function reviewBodyProblems(body: string): string[] {
  if (!body.trim()) return [];
  let v: unknown;
  try { v = JSON.parse(body); } catch { return ["the settings are not JSON {\"instructions\", \"format\"}"]; }
  if (!isRecord(v)) return ["the settings are not JSON {\"instructions\", \"format\"}"];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (k !== "instructions" && k !== "format") out.push(`unknown field ${k}`);
  if (v.instructions !== undefined && typeof v.instructions !== "string") out.push("instructions must be text");
  if (v.format !== undefined) {
    if (!isRecord(v.format)) out.push("format must be an object");
    else for (const [k, x] of Object.entries(v.format)) {
      if (k === "minSeverity") { if (!SEVERITIES.includes(x as Severity)) out.push("format.minSeverity must be low, medium or high"); }
      else if (k === "inline" || k === "suggestions" || k === "checked") { if (typeof x !== "boolean") out.push(`format.${k} must be true or false`); }
      else out.push(`unknown field format.${k}`);
    }
  }
  return out;
}

/** The settings a stored body holds; a body that does not read (reviewBodyProblems) is none, so the defaults post. */
export function readReviewBody(body: string): ReviewSettings {
  if (!body.trim() || reviewBodyProblems(body).length) return NO_REVIEW_SETTINGS;
  const v = JSON.parse(body) as { instructions?: string; format?: Partial<ReviewFormat> };
  return { instructions: (v.instructions ?? "").trim(), format: { ...DEFAULT_REVIEW_FORMAT, ...v.format } };
}

/** The body stored for `s`: keys in a fixed order, defaults and empty instructions left out; "" when nothing differs from the defaults. */
export function reviewBodyOf(s: ReviewSettings): string {
  const format = Object.fromEntries((Object.keys(DEFAULT_REVIEW_FORMAT) as (keyof ReviewFormat)[]).filter((k) => s.format[k] !== DEFAULT_REVIEW_FORMAT[k]).map((k) => [k, s.format[k]]));
  const instructions = s.instructions.trim();
  if (!instructions && !Object.keys(format).length) return "";
  return JSON.stringify({ ...(instructions && { instructions }), ...(Object.keys(format).length && { format }) });
}

const onOff = (b: boolean): string => (b ? "on" : "off");

/** The settings as they read in a diff: one line per option, then the instructions. */
export function shownReviewBody(body: string): string {
  if (body.trim() && reviewBodyProblems(body).length) return body;
  const s = readReviewBody(body);
  return [
    `Inline comments: ${onOff(s.format.inline)}`,
    `Suggested changes: ${onOff(s.format.suggestions)}`,
    `Lowest severity posted: ${s.format.minSeverity}`,
    `What was checked: ${onOff(s.format.checked)}`,
    "",
    s.instructions,
  ].join("\n").trimEnd();
}
