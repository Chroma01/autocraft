// A person's level on each tracked repo, on the access list: a short summary in their row, the repos when it is opened.
import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import { useApi, useQuery } from "../../api/client";
import type { AccessEntry, RepoAccess, RepoLevelName } from "../../api/types";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { Select } from "../../ui/atoms/Select";
import { cn } from "../../ui/cn";
import { useWrite } from "../../lib/hooks";
import { t } from "../../../../src/i18n/index.ts";

const LEVEL: Record<RepoLevelName, string> = { write: "Write", read: "Read", none: "None" };
const levelName = (l: RepoLevelName | null) => t(l ? LEVEL[l] : "Not read");

/** How many repos the person holds at each level, and where they are lowered; opens their repos. */
export function RepoSummary({ e, open, onToggle }: { e: AccessEntry; open: boolean; onToggle: () => void }) {
  const r = e.repos;
  const counts = e.role === "operator" ? [t("Write on every repo")] : [r.write && t("Write {n}", { n: r.write }), r.read && t("Read {n}", { n: r.read }), r.none && t("None {n}", { n: r.none }), r.unread && t("Not read {n}", { n: r.unread })].filter(Boolean);
  const lowered = r.lowered.length > 3 ? t("{repos} and {n} more", { repos: r.lowered.slice(0, 3).join(", "), n: r.lowered.length - 3 }) : r.lowered.join(", ");
  const Caret = open ? CaretDownIcon : CaretRightIcon;
  return (
    <button type="button" aria-expanded={open} aria-label={t("Repos of {login}: {summary}", { login: e.login, summary: [...counts, lowered && t("Lowered on {repos}", { repos: lowered })].filter(Boolean).join(", ") })} onClick={onToggle} className="flex w-full items-start gap-1.5 rounded py-1 text-left hover:text-accent-ink max-md:min-h-11 max-md:items-center">
      <Caret className="mt-0.5 shrink-0 max-md:mt-0" />
      <span className="num min-w-0 text-sm">
        <span className="block md:whitespace-nowrap">{counts.join(" · ")}</span>
        {lowered && <span className="block text-xs text-warn">{t("Lowered on {repos}", { repos: lowered })}</span>}
      </span>
    </button>
  );
}

/** Lowered repos first, then by level, then by name. */
const rank = (r: RepoAccess) => (r.lowered ? 0 : r.level === "write" ? 1 : r.level === "read" ? 2 : 3);

export function PersonRepos({ login }: { login: string }) {
  const api = useApi();
  const write = useWrite();
  const { data, error, refetch } = useQuery(`access-levels:${login}`, (a) => a.access.levels(login));
  const set = (repo: string, level: string) =>
    void write.run(repo, async () => {
      await (level === "read" || level === "none" ? api.access.lower(login, repo, level) : api.access.restore(login, repo));
      refetch();
    });
  const repos = data?.login === login ? [...data.repos].sort((a, b) => rank(a) - rank(b) || a.repo.localeCompare(b.repo)) : null;
  const operator = data?.role === "operator";
  return (
    <div className="mt-2">
      <ErrorLine error={error?.message ?? write.error} />
      {repos && !operator && <p className="pb-1.5 text-xs text-ink/65">{t("Lowering limits AutoCraft only, not GitHub.")}</p>}
      {repos && (
        <ul className="grid gap-x-4 rounded border border-line px-3 lg:grid-cols-2 2xl:grid-cols-3">
          {repos.map((r) => (
            <li key={r.repo} className="flex min-w-0 items-center gap-2 border-b border-line py-1 last:border-0 max-md:min-h-12">
              <span className="min-w-0 flex-1">
                <span className="block break-words text-sm">{r.repo}</span>
                {r.lowered && <span className="block text-xs text-warn">{t("GitHub: {level}", { level: levelName(r.source) })}</span>}
              </span>
              <span className={cn("shrink-0 text-xs", r.level === "write" ? "font-medium" : "text-ink/60")}>{levelName(r.level)}</span>
              {!operator && (
                <Select size="sm" aria-label={t("Lowering of {login} on {repo}", { login, repo: r.repo })} value={r.lowered ?? ""} disabled={write.busy === r.repo} onChange={(ev) => set(r.repo, ev.target.value)} className="shrink-0">
                  <option value="">{t("Not lowered")}</option>
                  <option value="read">{t("Lower to read")}</option>
                  <option value="none">{t("Lower to none")}</option>
                </Select>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
