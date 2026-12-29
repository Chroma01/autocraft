// Model and harness names as people read them, on the dashboard and in what AutoCraft posts. No imports: the server uses it too.

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/**
 * The display name of a model id. A prompt's alias names the family ("opus" -> "Opus"); a full id names the product and
 * version ("claude-opus-5-5" -> "Claude Opus 5.5", "claude-opus-4-1-20250805" -> "Claude Opus 4.1", "gpt-6.2-astra" ->
 * "Codex Astra 6.2", "gpt-6-luna" -> "Codex Luna 6"). Other ids are returned as they are.
 */
export function modelLabel(id: string | null | undefined): string {
  const t = (id ?? "").trim();
  const m = /^(claude-)?(opus|sonnet|haiku)(?:-(\d+)(?:-(\d{1,2}))?)?(?:-\d{8})?(?:\[[^\]]*\])?$/i.exec(t);
  if (m) {
    const version = m[3] ? ` ${m[3]}${m[4] ? `.${m[4]}` : ""}` : "";
    return `${m[1] ? "Claude " : ""}${capital(m[2]!)}${version}`;
  }
  const c = /^(?:gpt-(\d+(?:\.\d+)?)-)?(astra|sol|luna)$/i.exec(t);
  if (c) return `Codex ${capital(c[2]!)}${c[1] ? ` ${c[1]}` : ""}`;
  return t || "unknown model";
}

/** The name of a Task Runner's harness ("claude" -> "Claude"). */
export const harnessLabel = (harness: string): string => capital(harness);
