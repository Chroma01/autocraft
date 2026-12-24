// The outside of the merge train as the service runs it: its reads (World), its writes (Act), and whether GitHub wants a car up to date.
import type { Db } from "../db/index.ts";
import type { Act, World } from "./io.ts";

export type Parts = {
  world: World; act: Act; now(): number;
  /** Whether the repo's rules ask for branches that are up to date with the default branch. True when it cannot be read. */
  strict(db: Db, repo: string): Promise<boolean>;
};

/** Throws while the repo cannot be run by the new train: then its engine cannot be set, and a pass of it does nothing. */
export async function serviceParts(_db: Db, _repo: string): Promise<Parts> {
  throw new Error("the new merge train has no connection to GitHub yet");
}
