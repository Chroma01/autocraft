// What the read of a failed car is asked and what it answers (prompt merge.car-read). No Node imports (the prompt registry imports this file).

/** One failure of the car. `test`: the name that the job's log gives it (a test, or an error of a build), null when the job names none. */
export type CarReadFailure = { id: string /* "F1" */; check: string; test: string | null; text: string; onDefault: boolean | null; below: boolean | null };
export type CarReadAsk = {
  ref: string; repo: string; sha: string; failures: CarReadFailure[]; members: number[]; related: number[];
  /** Full shas of the range and of the upstream commits shown. */
  commits: string[];
  /** Everything but the failures' list of names, already cut to the budget and fenced. */
  information: string;
};
export type CarReadCause = {
  failures: string[]; cause: "car_pr" | "train_commit" | "incompatible_changes" | "default_branch" | "random" | "unknown"; prs: number[]; commits: string[];
  why: string; evidence: { at: string; shows: string }[]; confidence: number;
  step: { action: "repair_pr" | "land_first" | "new_pr" | "run_again" | "ask_maintainer"; pr: number | null; instruction: string } | null;
  stepConfidence: number; missing: string;
};
export type CarReadAnswer = { causes: CarReadCause[] };
