// What the read of a red car is given (src/merge/train/car-read-ask.ts CarReadAsk).
import type { CarReadAsk } from "../merge/train/car-read-ask.ts";
import type { Reach } from "./ask.ts";
import { known } from "./git.ts";
import type { Rows } from "./io.ts";
import type { Answer } from "./types.ts";

/** Null: the car is gone or has no failure. */
export async function carReadAsk(_reach: Reach, _rows: Rows, _sha: string): Promise<Answer<CarReadAsk | null>> {
  return known(null);
}
