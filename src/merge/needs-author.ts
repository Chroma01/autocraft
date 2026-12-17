// The `needs-author` label keeps a pull request out of the merge queue until a person removes it. The planner holds it out with a
// wait that is checked again at its `until` (MergeFacts.needsAuthor, the mirror's labels); the landing reads the label live as it
// reads the writers' reviews (src/merge/changes-requested.ts liveGateChecked), so a label added after the planner's read still holds.
// No other label gates landing.
export const NEEDS_AUTHOR_LABEL = "needs-author";

/** Why the landing holds a pull request that carries the label. */
export const NEEDS_AUTHOR_REASON = `labelled ${NEEDS_AUTHOR_LABEL}: it does not merge until the label is removed`;
