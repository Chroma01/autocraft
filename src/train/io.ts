// How the merge train meets the world: the store (rows), the world (reads) and act (writes). One step is
// store.load, world.read, decide, store.intents, act.perform, store.results (src/train/loop.ts).
import type { Db } from "../db/index.ts";
import type { Expected } from "./expected.ts";
import type { Told } from "./told.ts";
import type { Action, Answer, Car, Entry, Job, OutboxRow, PrRead, Snapshot, Tip, Verdict } from "./types.ts";

/** Whether a commit is the head of a second PR of the repo. "Closed": all others are closed. */
export type Shared = boolean | "closed";

/** What the rows say, read in one wave. `tips` are as last stored: every commit the snapshot is to have, with the last answers. */
export type Rows = Pick<Snapshot, "train" | "entries" | "weights" | "culprits" | "cars" | "tips" | "verdicts" | "jobs" | "waits" | "told" | "landedToday" | "leftovers"> & {
  repo: string;
  /** The last complete read of each entry's PR, by entry id, and when a webhook last said that a PR changed, by PR number. */
  reads: Record<number, PrRead>; changed: Record<number, number>;
  /**
   * What AutoCraft's own item says of each live entry, by entry id: `hold` and `approval` of its PrRead, and the commit of a newer
   * approval. GitHub is asked only whether the approver may still write, and whether `newer` contains the entry's commit. An entry
   * without one could not be compared, so its read is unknown.
   */
  standing: Record<number, { hold: PrRead["hold"]; approval: "stands" | "withdrawn"; newer: string | null }>;
  /** The number that people and the item core know each live car by (merge_batches.id), by car id. */
  numbers: Record<string, number>;
  /** An invariant that did not hold: nothing lands until an operator sets the engine again. */
  violation: string | null;
  /** The default branch head last seen; null before the first. */
  seenHead: string | null;
  /** The checks a car must pass, without what GitHub's rules add in this step. */
  expected: Expected;
  /** Rows of the outbox that are not sent, oldest first. */
  unsent: OutboxRow[];
  /** Successes of AutoCraft's own merge check, posted or about to be, on the pull requests of cars that have not landed (`car`: its id). */
  successes: { number: number; head: string }[];
  /** The step only ends what is under way: no job is started. */
  cleaning?: true;
  /**
   * The entries whose own commit is read too (Snapshot.own). `shared`: it is the head of a second PR, open or "closed". `onto`: the commit of the default
   * branch it is judged against; missing: the head.
   */
  asksOwn?: { entry: number; shared: Shared; onto?: string }[];
};

/** The part of the snapshot that only the outside can tell. `tips` has every tip of `Rows.tips`, read again or as it was, and the head when it has the tree that a live car stands on. */
export type Outside = Pick<Snapshot, "prs" | "head" | "rooted" | "tips" | "own">;

/** What an act came to. */
export type Result =
  /**
   * The answer to one try of a wait. For an action's own wait the intent has written the try. Three kinds of wait are act's: `job:<key>`,
   * `send:<outbox key>` and `recheck:<PR number>`. For those this result writes the try, and "known" ends the wait. `retryAfter` is in ms.
   */
  | { is: "wait"; wait: string; answer: Answer<null>; retryAfter?: number }
  /** The first result of a job stands. */
  | { is: "job"; key: string; result: NonNullable<Job["result"]> }
  | { is: "verdict"; verdict: Verdict }
  | { is: "tip"; tip: Tip }
  /** From a "read" action: the next step finds it in `Rows.reads`. */
  | { is: "read"; entry: number; read: PrRead }
  | { is: "sent"; key: string }
  | { is: "branch gone"; sha: string }
  /** The loop's own: the head, the checks a car must pass, and an invariant that did not hold. */
  | { is: "checks"; expected: Expected }
  | { is: "head"; sha: string }
  /** Why a car whose checks pass does not land (landing.ts heldNotes), where that differs from what its row says. */
  | { is: "note"; car: string; text: string | null }
  | { is: "violation"; text: string };

/** The branch of a car, named after its tip, so that pushing it twice changes nothing. */
export const carBranch = (sha: string): string => `autocraft-train/${sha}`;

/**
 * Whether the car is one PR at its own commit, which lands on its own CI (own.ts): every other car has a commit that was made for it. It is made
 * as "landing", and lands or ends. Its commit, runs, branch and pull request are the contributor's: nothing here starts, cancels, explains or
 * deletes any of them.
 */
export const isDirect = (car: Pick<Car, "kind" | "members" | "tip">, entries: readonly Pick<Entry, "id" | "sha">[]): boolean =>
  car.kind === "train" && car.members.length === 1 && entries.some(({ id, sha }) => id === car.members[0] && sha === car.tip.sha);

export type Store = {
  /** Null: the rows have a newer format than this code knows, so it leaves the repo alone. */
  load(db: Db, repo: string, now: number): Promise<Rows | null>;
  /** One guarded transaction, with what the item core is to hear of it (`deliver` sends that). False: another step was first, and nothing is written. */
  intents(db: Db, rows: Rows, actions: readonly Action[], now: number, told?: Told, seen?: readonly Result[]): Promise<boolean>;
  /** The same, on the version after the intents. */
  results(db: Db, rows: Rows, results: readonly Result[], now: number): Promise<boolean>;
};

export type World = {
  /** Never throws. The loop stores the tips and reads that differ from the rows, and the head when it is known. */
  read(rows: Rows, now: number): Promise<Outside>;
};

export type Act = {
  /**
   * The outside writes of `actions`, then what else is wanted: jobs without a result and unsent outbox rows whose wait is due. `rows`
   * are from before the intents, so the jobs and outbox rows of `actions` are not in them. Never throws.
   *
   * Work longer than a few seconds (a build, a model) must not hold the step: it runs on in this process, one run per job key, and
   * calls `wake` when it is done; the next perform returns its results. Work that a killed process lost is started again, because
   * its job still has no result. A result is returned until a step's rows have it.
   */
  perform(actions: readonly Action[], rows: Rows, now: number, wake: () => void): Promise<Result[]>;
};
