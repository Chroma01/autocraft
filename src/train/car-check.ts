// The check of a car in the build pods: formatting, lint and the tests of the files its PRs change, before GitHub's CI gets to them.
import type { Reach } from "./ask.ts";
import { unknown } from "./git.ts";
import type { Rows } from "./io.ts";
import type { Answer, CarChecked, Job } from "./types.ts";

export async function checkCar(_reach: Reach, _rows: Rows, _job: Extract<Job, { kind: "car check" }>): Promise<Answer<CarChecked>> {
  return unknown("not built");
}
