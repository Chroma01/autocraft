// GitHub's repository permissions as levels. `repo_permissions` and `author_permissions` keep GitHub's own words.
import type { Level } from "./model.ts";

/** The words that let a person push to a repository. */
export const GITHUB_WRITE_WORDS = ["write", "maintain", "admin"] as const;

export const levelOfGithub = (word: string | null | undefined): Level =>
  !word || word === "none" ? "none" : (GITHUB_WRITE_WORDS as readonly string[]).includes(word) ? "write" : "read";
