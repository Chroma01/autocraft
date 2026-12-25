// Which car has to be built again, and which stays although it can never land: it still tells whose failure it has.
import type { Tip } from "./types.ts";
import { causes, isOut, no, yes, type View } from "./view.ts";

/** It holds, or may hold, a failure that is not known to come from outside. */
export function unexplained(v: View, at: number): boolean {
  const reading = v.line[at]?.reading;
  return !reading || reading.unread.length > 0 || causes(v, at).some(({ cause }) => cause !== "outside" && cause !== "not reached");
}

/**
 * Its failure is its own, or the car below it is still to tell, and it can be halved. Both halves are built anew then, so its commit may
 * conflict with the default branch. One entry goes out only by a failure on the present base, so its car is built again.
 */
function isSearched(v: View, at: number): boolean {
  const one = v.line[at];
  if (!one?.reading?.ended || one.reading.unread.length || one.car.members.length < 2) return false;
  return causes(v, at).some(({ failed, cause }) => failed.repeated && (cause === "inside" || cause === "unknown" || (cause === null && at > 0)));
}

/** Whether the runs of a commit may have tested it merged with another branch than the default one. */
export const isTurned = (tip: Tip | null | undefined): boolean => tip?.pull.is === "known" && tip.pull.value?.turned === true;

/** A car below conflicts with the default branch, so nothing can be built on it with the head merged in: that one goes first. */
export const isBlocked = (v: View, at: number): boolean => v.line.slice(0, at).some(({ tip }) => yes(tip?.conflict));

/** The lowest car with a member that is out, or that cannot be merged into the default branch, or whose runs do not count. */
export function deadCar(v: View): { at: number; cause: "conflict" | "member out"; why: string } | null {
  // Built again on the head, a car that passes lands with everything below it, also what is red without it.
  const passing = v.line.findLastIndex(({ reading }) => reading?.passes);
  let waits = false;
  for (const [at, { car, tip }] of v.line.entries()) {
    const out = car.members.some((id) => isOut(v, id));
    // What stands on a car in question is built again when that one goes, or searched when it has landed.
    const stays = at > passing && (waits || (!out && isSearched(v, at)));
    if (yes(tip?.conflict) && !stays) return { at, cause: "conflict", why: "it conflicts with the default branch" };
    if (at === 0 && no(v.s.rooted)) return { at, cause: "conflict", why: "the default branch was rewound under it" };
    if (isTurned(tip) && !isBlocked(v, at)) return { at, cause: "conflict", why: "its pull request was turned to another branch, which its runs may have tested" };
    if (out) return { at, cause: "member out", why: "a member went out" };
    waits ||= unexplained(v, at);
  }
  return null;
}
