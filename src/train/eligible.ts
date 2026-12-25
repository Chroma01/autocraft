// Whether an entry may still land. An exit comes from a stated fact: no part of a read that is unknown can take an entry out.
// A push, a comment, a finding, a question and a second merge command are not even in a read, so they cannot matter.
import type { Answer, Entry, Exit, ExitReason, PrRead } from "./types.ts";

const FRESH_MS = 60_000;

const exit = (reason: ExitReason, evidence: string): Exit => ({ reason, evidence, failure: null });

/** The PR was merged by somebody else, or its approved commit is in the default branch. */
export function mergedOutside(read: PrRead, branch: string): boolean {
  return (read.state === "merged" && read.base === branch) || (read.inDefault.is === "known" && read.inDefault.value);
}

/** Reasons 1 to 7, from a known read. Null: it may land. */
export function exitOf(entry: Entry, read: PrRead, branch: string): Exit | null {
  if (mergedOutside(read, branch)) return null;
  if (read.hold) return exit("held", `held by ${read.hold.by}: ${read.hold.note}`);
  if (read.state === "closed") return exit("closed", "closed without being merged");
  if (read.draft) return exit("draft", "converted to draft");
  const changes = read.changesRequested;
  if (changes && changes.at >= entry.approval.at) return exit("changes requested", `changes requested by ${changes.by} after the approval`);
  if (read.approval !== "stands") return exit("approval gone", `the approval by ${entry.approval.by}: ${read.approval}`);
  if (read.base !== branch) return exit("base changed", `it now targets ${read.base}`);
  const newer = read.newerApproval;
  if (newer?.containsThis.is === "known" && !newer.containsThis.value)
    return exit("superseded", `${newer.sha} was approved later and does not contain ${entry.sha}`);
  if (read.commitExists.is === "known" && !read.commitExists.value) return exit("superseded", `GitHub states that ${entry.sha} no longer exists`);
  return null;
}

/** Reason 8. */
export function conflictExit(why: string): Exit {
  return exit("conflict", why);
}

/** Reason 9. */
export function culpritExit(evidence: string, failure: NonNullable<Exit["failure"]>): Exit {
  return { reason: "culprit", evidence, failure };
}

/** What stops an entry from landing in this second: nothing, an exit, a read that is not fresh, or a part nobody could read. */
export function landingBar(entry: Entry, answer: Answer<PrRead> | undefined, branch: string, now: number): "none" | "exit" | "stale" | "unknown" {
  if (entry.state === "landed") return "none";
  if (entry.state === "out") return "exit";
  if (answer?.is !== "known") return "unknown";
  const read = answer.value;
  if (exitOf(entry, read, branch)) return "exit";
  if (now - read.at >= FRESH_MS) return "stale";
  if (mergedOutside(read, branch)) return "none";
  const whole = read.commitExists.is === "known" && (!read.newerApproval || read.newerApproval.containsThis.is === "known");
  return whole ? "none" : "unknown";
}
