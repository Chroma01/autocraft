// The path filters of a GitHub workflow (`on.pull_request.paths`), as far as a list of paths may use them: `*` within a folder, `**`
// across folders. Dotfiles count like any other file, which Node's path.matchesGlob does not do.

/** Whether a pattern can be read here. Refused are GitHub's other signs (`!`, `?`, `+`, `[]`, `\`), and a start that no path in a repository has. */
export const isPathGlob = (pattern: unknown): pattern is string => typeof pattern === "string" && /^(?!\.{0,2}\/)[^!?+[\]\\]+$/.test(pattern) && pattern.trim() === pattern;

/** Whether one of the files fits one of the patterns. */
export function anyPathFits(patterns: readonly string[], files: readonly string[]): boolean {
  const signs: Record<string, string> = { "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*" };
  const tests = patterns.map((pattern) => new RegExp(`^${pattern.replace(/(?<![^/])\*\*\/|\*\*|\*|[.^$(){}|]/g, (sign) => signs[sign] ?? `\\${sign}`)}$`, "s"));
  return files.some((file) => tests.some((one) => one.test(file)));
}
