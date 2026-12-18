import { writtenRepoOf } from "../../owners.ts";

/** `https://github.com/<owner>/<repo>/pull/<n>` (or `/issues/<n>`), `<owner>/<repo>#<n>`, or `<repo>#<n>` of the home owner's repo. */
export function parseItemRef(input: unknown): { repo: string; number: number } {
  const t = typeof input === "string" ? input.trim() : "";
  const m = /^https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/(?:pull|issues)\/([1-9][0-9]*)(?:[/?#].*)?$/.exec(t)
    ?? /^(?:([A-Za-z0-9._-]+)\/)?([A-Za-z0-9._-]+)#([1-9][0-9]*)$/.exec(t);
  if (!m) throw new Error("not an item: use a GitHub URL, repo#number or owner/repo#number");
  return { repo: writtenRepoOf(m[1] ? `${m[1]}/${m[2]}` : m[2]!), number: Number(m[3]) };
}
