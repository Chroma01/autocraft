// Model and harness names as people read them, on the dashboard and in what AutoCraft posts. No imports: the server uses it too.

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/**
 * The display name of a Claude or Codex model id, or null for any other id. A prompt's alias names the family ("opus" -> "Opus"); a full id names the product and
 * version ("claude-opus-5-5" -> "Claude Opus 5.5", "claude-opus-4-1-20250805" -> "Claude Opus 4.1", "gpt-6.2-astra" ->
 * "Codex Astra 6.2", "gpt-6-luna" -> "Codex Luna 6").
 */
function knownLabel(t: string): string | null {
  const m = /^(claude-)?(opus|sonnet|haiku)(?:-(\d{1,3})(?:-(\d{1,2}))?)?(?:-\d{8})?(?:\[[^\]]*\])?$/i.exec(t);
  if (m) {
    const version = m[3] ? ` ${m[3]}${m[4] ? `.${m[4]}` : ""}` : "";
    return `${m[1] ? "Claude " : ""}${capital(m[2]!)}${version}`;
  }
  const c = /^(?:gpt-(\d{1,3}(?:\.\d{1,3})?)-)?(astra|sol|luna)$/i.exec(t);
  if (c) return `Codex ${capital(c[2]!)}${c[1] ? ` ${c[1]}` : ""}`;
  return null;
}

/** The display name of a model id (knownLabel); other ids are returned as they are. */
export function modelLabel(id: string | null | undefined): string {
  const t = (id ?? "").trim();
  return knownLabel(t) ?? (t || "unknown model");
}

/**
 * The model name a public post shows, or null for none. The id comes from a person's Task Runner and can be a private name or
 * any text, so one that is not a plain Claude or Codex id is reduced to the family it names.
 */
export function publicModelName(id: string | null | undefined): string | null {
  const t = (id ?? "").trim();
  const family = /(?:^|[^a-z0-9])(opus|sonnet|haiku|astra|sol|luna)(?:[^a-z0-9]|$)/i.exec(t)?.[1];
  return knownLabel(t) ?? (family ? knownLabel(family) : null);
}

/** The name of a Task Runner's harness ("claude" -> "Claude"). */
export const harnessLabel = (harness: string): string => capital(harness);
