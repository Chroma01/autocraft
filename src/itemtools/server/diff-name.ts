// The name of a cached pull request diff: <number>-<head>-<base>.diff, `base` a short digest of the base branch's name, since the
// diff of one head differs by the branch it merges into.
import { createHash } from "node:crypto";

export const diffName = (number: number, head: string, base: string): string =>
  `${number}-${head}-${createHash("sha256").update(base).digest("hex").slice(0, 12)}`;
