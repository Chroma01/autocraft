// The objects of the merge train, what one step knows, and what it can do. All rows belong to one repository; times are ms.
import type { CarReadAnswer, CarReadFailure, CarReadNames } from "../merge/train/car-read-ask.ts";
import type { LineLookAnswer, LineLookNames } from "../merge/train/line-look-ask.ts";

/** What the outside said. Unknown is every answer that is not a complete yes or no, also one older than what we know. */
export type Answer<T> = { is: "known"; value: T } | { is: "refused"; reason: string } | { is: "unknown"; why: string };

/** The only nine reasons that take an entry out. */
export type ExitReason = "held" | "closed" | "draft" | "changes requested" | "approval gone" | "base changed" | "superseded" | "conflict" | "culprit";
/** `failure` is set for a culprit: the commit and the signature it went out for, and who named it. */
export type Exit = { reason: ExitReason; evidence: string; failure: { sha: string; signature: string; source: Verdict["source"] } | null };

/** One approval of one PR at one commit. Only state, carId, rode, out and cleared ever change; "landed" and "out" are final. */
export type Entry = {
  id: number; pr: number; sha: string; seq: number; admittedAt: number; approval: { by: string; at: number; how: string };
  /** The craft-libs commit it needs. */
  needsPin: string | null;
  state: "waiting" | "riding" | "landed" | "out"; carId: string | null; out: Exit | null;
  /** It is or was in a car. One that waits again since its car was replaced goes before those that never rode. */
  rode: boolean;
  /** Signatures it was shown not to cause: only elimination can put it out for them. */
  cleared: string[];
};

/** "Not landed": the car was one PR at its own commit (io.ts isDirect), and did not land. */
export type RetireCause = "member out" | "car below replaced" | "split" | "conflict" | "probe read" | "not landed";
export type Commit = { sha: string; tree: string };

/** A fixed list of entries merged in order. Only state and endCause ever change. A probe is no part of the line and its parent is null. */
export type Car = {
  id: string; kind: "train" | "probe"; parent: string | null; members: number[]; tip: Commit; createdAt: number; replaces: string | null;
  /** The commit it was built on: the parent's tip, or a default branch commit. The bottom car's is the root of the chain. */
  on: string;
  /** The default branch head merged in first, the pin commit's craft-libs commit, and the commit its members stand on. */
  sync: Commit | null; pin: string | null; base: Commit;
  state: "testing" | "landing" | "landed" | "retired"; endCause: RetireCause | null;
};

/**
 * `stage` is how far the job came: a setup failure proves nothing, and only "tests" (it ran its tests) can be in a baseline. For a
 * failed build, `tests` holds the errors it names, worded so that the same error reads the same in every run; empty if unknown.
 * `complete`: the log proves that every test ran. Without it more may be broken than is named, so no baseline covers it.
 */
export type Failure = {
  stage: "setup" | "build" | "tests"; tests: string[]; complete: boolean;
  /**
   * The jobs that did not end well, when all this one says is how the jobs before it ended (repeatsOthers); else empty. Given for each
   * failure without a name; missing there: not looked at.
   */
  repeats?: string[];
};
export type Attempt = {
  n: number; state: "queued" | "running" | "success" | "failed" | "cancelled" | "timed out" | "skipped";
  /** Known of every attempt that ended (readAttempts): the order of the runs of two workflows goes by it. */
  startedAt: number | null; endedAt: number | null;
  /** Read from the log; null unless the state is "failed". */
  failure: Answer<Failure> | null;
  /** The run chose no jobs or tests by changed files (an event other than pull_request). Missing: it may have left some out. */
  full?: true;
};
/** Every attempt of one check on one commit, oldest first. `workflow` is the path of the workflow file that runs it, once known. */
export type Check = { name: string; app: string; attempts: Attempt[]; workflow?: string };
/**
 * What a commit is tested by. A probe has no pull request: its number is 0, and it is open from its first run on.
 * `lacked`: what the default branch had when the pull request was opened and the commit lacks. GitHub tests the two merged.
 * `turned`: somebody turned one of its pull requests to another branch, so its runs may have tested it merged with that one.
 * `theirs`: it is the pull request of an entry that lands at its own commit (io.ts isDirect), not one opened for a car: only its merge is ours.
 * It counts as closed when it is at another commit or for another branch.
 */
export type Pull = { number: number; state: "open" | "merged" | "closed"; openedAt: number; lacked: Answer<"nothing" | "commits" | "content">; turned?: true; theirs?: true };

/** What is known about one commit. Cars with the same tip share it. */
export type Tip = Commit & {
  /** The pull request opened for it; null when there is none. */
  pull: Answer<Pull | null>; checks: Answer<Check[]>;
  /** Whether it conflicts with the default branch. */
  conflict: Answer<boolean>;
  /** What the default branch has that it lacks: nothing, only commits (merging changes no file), or content. */
  behind: Answer<"nothing" | "commits" | "content">;
  /** For each list of `paths` in Train.expected: whether the car changes a file that fits, against the default branch when that was at `head`. None: not known. */
  touches?: { paths: string[]; head: string; any: boolean }[];
  /** Whether the default branch has it, as read in this step. Only of a commit that lands without a car (Pull.theirs), and never stored. */
  inDefault?: Answer<boolean>;
};

/** What is known of an entry's own commit and its pull request, for a landing without a car (own.ts). */
export type Own = {
  /** The PR now: its head, the branch it is for, and whether it was ever for another one. */
  head: string; base: string; turned: boolean;
  /** The commit is the head of a second PR too, and a run may be of that one: it is open, or it was and no log says what was tested. */
  shared: boolean;
  checks: Check[];
  /** The names of the Actions checks that succeeded in a run for the event `pull_request`. */
  pulled: string[];
  /** The commit of the default branch it is judged against, and the one that its CI tested it merged with; null: not known. */
  onto: string; tested: string | null;
  /** What a log of its CI says it tested, where that is not this commit merged with one of the default branch. */
  strange?: string;
  /** Its commit as a car of one would have it, and the commit where it left the default branch. */
  tip: Omit<Tip, "checks" | "touches">; from: Commit;
  /** The files it changes, and those that the default branch changed up to `onto`: since `tested`, or if that is null since the two parted. */
  files: string[]; since: string[];
};

/** One finding about one failure on one commit. Never edited. The judge writes the model's, also "unknown" when it cannot say. */
export type Verdict = {
  sha: string; signature: string; cause: "entry" | "outside" | "unknown"; entries: number[]; confidence: number; reason: string;
  /** `check`: what git says of a failure that the check of the car found (car-blame.ts). */
  source: "model" | "elimination" | "probe" | "check"; at: number;
};

/** What the check of a car in the build pods came to (car-check.ts). */
export type CarChecked = {
  /** Steps that ran to their end. */
  ran: ("fmt" | "lint" | "tests")[];
  /** `file`: path in the repository, null if the log names none. `name`: the test, lint or error code. `text`: the first lines, at most 1000 characters. */
  failed: { step: "fmt" | "lint" | "tests"; file: string | null; line: number | null; name: string; text: string }[];
  /** What failed too, but is not shown to be the car's: the commit below it fails so as well, or gave no answer. `isNew`: a test that is not there. */
  others?: (CarChecked["failed"][number] & { isNew?: true })[];
  /** build_tasks.id, for the log. */
  task: number;
};

/**
 * The model call that a read of a red car has made, and what its reply is read against: another process goes on with it (car-read.ts).
 * `nonPublic`: whether the model was shown commits, diffs or messages of a dependency that is not public; missing in a call noted before
 * it was written down, which counts as true.
 */
export type CarReadCall = { call: number; nonPublic?: boolean } & CarReadNames;
/**
 * What the read of a red car came to (car-read.ts). `failures`: what the ids in the answer stand for. `answer` null: there is none, for the
 * reason in `why`. `call`: the model call (remote_calls.id), null when none was made. `at`: when it came to this; missing in a result that was
 * stored before it was written down.
 */
export type CarRead = { call: number | null; at?: number; failures: Pick<CarReadFailure, "id" | "check" | "test">[] } & ({ answer: CarReadAnswer } | { answer: null; why: string });

/** What a look at the whole line is about (line-look-rules.ts). The key names what happened, so that it is asked about once. */
export type LineEvent = { key: string; at: number } & (
  | { what: "car failed"; sha: string }
  /** `failure`: check and test, as failuresIn gives them. `before`: earlier cars that failed with it. */
  | { what: "same failure"; failure: string; sha: string; before: string[] }
  | { what: "short car"; car: string; members: number; carSize: number }
  | { what: "nothing lands"; since: number; usualMs: number }
);
/** The model call that a look has made, when, what its reply is read against, and the other looks whose events it was asked about too. */
export type LineLookCall = { call: number; at: number; together: string[] } & LineLookNames;
/** What a look at the line came to (line-look.ts). `answer` null: there is none, for the reason in `why`; `with`: another look has it. */
export type LineLook = { call: number | null } & ({ answer: LineLookAnswer } | { answer: null; why: string; with?: string });
/**
 * What the rule for a look needs beside the rest (src/data/train/line-look.ts). `asked`: the keys of the events that were asked about. `read`:
 * the tips of the cars whose read has just ended, with or without an answer. `landed`: when cars landed, newest first. `aside`: approved PRs
 * that are on hold or have an open question.
 */
export type LineFacts = { asked: string[]; read: string[]; landed: number[]; aside: number };

export type Train = {
  /** Goes up with every write, so a car made at a version has an id nobody else can make. */
  version: number; format: number; paused: boolean; losses: number; branch: string;
  /** `depth`: runs at a time. `carSize`: entries of a new car at most. `maySkip`: a check that only some cars run. `paths`: see neededOn. */
  depth: number; carSize: number; expected: { name: string; app: string; usualMs: number; maySkip?: boolean; paths?: string[] }[]; strict: Answer<boolean>; dailyLimit: number | null;
  /** Whether cars are checked in the build pods too (car-check-rules.ts). `watch`: what it finds is only logged. Missing: they are not. */
  carCheck?: "watch" | "on";
  /** Whether a model says why a red car failed (car-read.ts). `on`: it decides who goes out (car-read-verdicts.ts); `watch`: its answer is only stored. Missing: it is not asked. */
  carRead?: "watch" | "on";
  /** Whether a model looks at the whole line when a car fails or landings slow down (line-look.ts). Nothing here reads its answer. Missing: it does not. */
  lineLook?: "watch";
};

/** One thing we wait on from outside. Every try updates it by the retry rule; `last` is null until the try was answered. */
export type Wait = {
  what: string; firstAt: number; tries: number; nextAt: number; toldAt: number | null;
  last: { is: "refused" | "unknown"; text: string } | null;
};

/**
 * Build one car locally and push its branch, before any row names it. `probe` adds an empty commit instead of entries: the time
 * the failure in question was first seen, written into the commit so that each question gets a run of its own. `again` (when the car it
 * replaces was made): the runs of the same commit do not count, so an empty commit under the entries gives the car another one. `max`:
 * how many entries to place; the others are left for a later car.
 */
export type BuildInput = { on: string; sync: string | null; entries: number[]; probe: number | null; resolutions: string[]; again?: number; max?: number };
/** Entries in none of the lists were left for a later car. A build that could place nothing for a passing reason is not done. */
export type Built = {
  tip: Commit; base: Commit; sync: Commit | null; pin: string | null; placed: number[]; contained: number[];
  /** `key` is the hash of the conflicting contents; `personOnly`: only a person may write one of the files. */
  conflicts: { entry: number; key: string; personOnly: boolean }[];
};
/** Work of a model, a sandbox or git, keyed by content. Results never change; an unknown leaves the job wanted. */
export type Job = { key: string; requestedAt: number } & (
  | { kind: "build"; input: BuildInput; result: Built | null }
  /** `after`: the build that met the conflict again although it was given the resolution before. */
  | { kind: "resolution"; input: { entry: number; key: string; after?: string }; result: { resolved: boolean; why: string } | null }
  | { kind: "diagnosis"; input: { sha: string; signature: string; check: string }; result: "verdict written" | null }
  /** `on`: the commit the car's entries stand on, so the files they change are on..sha. */
  | { kind: "car check"; input: { sha: string; on: string }; result: CarChecked | null }
  /** Why the car with this tip failed. It stays wanted when the car is gone. `asked` is no part of its key. */
  | { kind: "car read"; input: { sha: string; asked?: CarReadCall }; result: CarRead | null }
  /** What holds landings up. `asked` is no part of its key. */
  | { kind: "line look"; input: { events: LineEvent[]; asked?: LineLookCall }; result: LineLook | null }
);

/** Comments (`pr` set) and notices to the maintainers. The key is unique, so each is sent once. */
export type OutboxRow = { key: string; pr: number | null; body: string; sentAt: number | null };

/** One complete read of an entry's PR, and how the PR stands to this entry. */
export type PrRead = {
  at: number; state: "open" | "closed" | "merged"; draft: boolean; base: string; head: string;
  hold: { by: string; note: string } | null;
  /** The newest standing one by someone who may write to the repository. */
  changesRequested: { by: string; at: number } | null;
  approval: "stands" | "withdrawn" | "dismissed" | "approver lost access";
  newerApproval: { sha: string; containsThis: Answer<boolean> } | null;
  commitExists: Answer<boolean>; inDefault: Answer<boolean>;
  /** The head of the default branch that `inDefault` speaks of, and the newest one that was read not to have the commit. */
  onHead?: string | null; without?: string | null;
};

/** Everything decide reads. */
export type Snapshot = {
  train: Train;
  /** All waiting and riding entries, and every member of a live car whatever its state. */
  entries: Entry[];
  /** The weight people see on the PR now, by PR number: the heaviest entries go into the next car. */
  weights: Record<number, number>;
  /** Entries out as culprits whose PR has no later entry. */
  culprits: Entry[];
  /** Cars that are testing or landing. */
  cars: Car[];
  /**
   * Tips of the live cars, of `leftovers`, of verdicts on live entries, of the failures of `culprits`, and every tip with the tree
   * of a live car's base or sync.
   */
  tips: Tip[];
  verdicts: Verdict[]; jobs: Job[]; waits: Wait[];
  /** Keys of the outbox. */
  told: string[];
  /** By entry id. */
  prs: Record<number, Answer<PrRead>>;
  /** By entry id, for the entries that may land without a car. Missing: nobody asked. */
  own?: Record<number, Answer<Own>>;
  head: Answer<Commit>;
  /** Whether the bottom car's `on` and every `sync` of the line are in the default branch. "No" needs two reads by different routes. */
  rooted: Answer<boolean>;
  landedToday: number;
  /**
   * Commits whose car branch still exists, that are the tip of a retired or landed car or of a finished build, and that no live
   * car has as tip. Never a branch that only a running build knows. decide spares a build that can still become a car.
   */
  leftovers: string[];
  /** Missing: nobody asked, and the line is not looked at. */
  line?: LineFacts;
};

/** `why` names the fact an action rests on. An action with `wait` is one try of it, written with the intent; `tell` sets its toldAt instead. */
export type Action = { why: string } & (
  // Rows, written in one transaction.
  | { do: "out"; entry: number; exit: Exit }
  | { do: "landed outside"; entry: number }
  /**
   * Retire and insert together. Members of an inserted car ride in it, except one that has landed: it stays landed. `waiting` go
   * back to waiting; `losses` is added to the train's.
   */
  | { do: "cars"; retire: { car: string; cause: RetireCause }[]; insert: Car[]; waiting: number[]; losses: 0 | 1 }
  | { do: "car state"; car: string; to: "testing" | "landing" }
  /** The cars and their riding entries landed; losses go to 0. */
  | { do: "landed"; cars: string[] }
  | { do: "admit again"; culprit: number; cleared: string[] }
  | { do: "job"; job: Job }
  | { do: "verdict"; verdict: Verdict }
  | { do: "tell"; row: OutboxRow; wait: string | null }
  | { do: "wait"; wait: string }
  | { do: "answered"; wait: string }
  // Outside, each safe to repeat.
  /** Read the PRs of these entries completely, now. */
  | { do: "read"; entries: number[]; wait: string }
  /** `over`: checks that failed only as the default branch does. `onto`: the head of the default branch that was judged by; null: not known. */
  | { do: "merge"; car: string; pull: number; sha: string; over: string[]; onto: string | null; wait: string }
  | { do: "open"; car: string; sha: string; wait: string }
  /** `attempt` is the last one read; 0 starts a check that never appeared. */
  | { do: "rerun"; sha: string; checks: { name: string; attempt: number }[]; wait: string }
  | { do: "cancel"; sha: string; wait: string }
  | { do: "delete branch"; sha: string; wait: string }
);
