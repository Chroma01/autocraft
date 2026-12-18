// A repo's review settings on its project page: the instructions added to its review prompts, how its reviews are posted,
// what no setting changes, their revisions and, for whoever runs the repo, the edit (check, diff, note) and rollback.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { PencilSimpleIcon } from "@phosphor-icons/react";
import { t } from "../../../../src/i18n/index.ts";
import { useApi, useQuery } from "../../api/client";
import type { PromptCheckReply, RepoReviewSettings, ReviewFormat } from "../../api/types";
import { Button } from "../../ui/atoms/Button";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { Textarea } from "../../ui/atoms/Textarea";
import { TimeAgo } from "../../ui/atoms/TimeAgo";
import { CheckRow } from "../../ui/molecules/CheckRow";
import { DisclosurePanel } from "../../ui/molecules/DisclosurePanel";
import { Facts } from "../../ui/molecules/Facts";
import { Markdown } from "../../ui/molecules/Markdown";
import { Section } from "../../ui/molecules/Section";
import { Segmented } from "../../ui/molecules/Segmented";
import { useWrite } from "../../lib/hooks";
import { RevisionList, ReviewStep, isConflict, savedOrThrow } from "../prompts/review";

/** The server's limit (src/prompts/checks.ts GUIDANCE_MAX). */
const INSTRUCTIONS_MAX = 4000;

const severityLabel = (s: ReviewFormat["minSeverity"]): string => (s === "low" ? t("Low") : s === "medium" ? t("Medium") : t("High"));
const onOff = (b: boolean): string => (b ? t("On") : t("Off"));

export function RepoReviewSettingsSection({ repo }: { repo: string }) {
  const api = useApi();
  const { data, error } = useQuery(`review-settings:${repo}`, (a) => a.reviewSettings.get(repo));
  const [editing, setEditing] = useState(false);
  const shown = data?.repo === repo ? data : undefined;
  useEffect(() => {
    if (shown && window.location.hash === "#review-settings") document.getElementById("review-settings")?.scrollIntoView();
  }, [shown]);
  return (
    <Section id="review-settings" title={t("Review settings")} className="scroll-mt-4 border-t border-line pt-3">
      {!shown ? (
        error ? <ErrorLine error={error.message} /> : <p role="status" className="text-sm text-ink/50">{t("Loading.")}</p>
      ) : editing ? (
        <ReviewSettingsEditor s={shown} onClose={() => setEditing(false)} />
      ) : (
        <div className="flex flex-col gap-3">
          {shown.instructions.trim() ? <Markdown source={shown.instructions} className="text-sm" /> : <p className="text-sm text-ink/60">{t("No review instructions.")}</p>}
          <Facts rows={[
            [t("Inline comments"), onOff(shown.format.inline)],
            [t("Suggested changes"), onOff(shown.format.suggestions)],
            [t("Lowest severity posted"), severityLabel(shown.format.minSeverity)],
            [t("What was checked"), onOff(shown.format.checked)],
            [t("Always posted"), t("Blocking findings, each finding's file and line, the model's name and the Recommendation line")],
          ]} />
          {shown.rev !== null && (
            <p className="text-xs text-ink/60">r{shown.rev}{shown.author ? ` · ${shown.author}` : ""}{shown.at ? <> · <TimeAgo iso={shown.at} /></> : null}</p>
          )}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className="text-ink/60">{t("Instructions added to")}</span>
            {shown.prompts.map((id) => (
              <Link key={id} to={`/prompts#${encodeURIComponent(id)}`} className="inline-flex items-center rounded font-mono text-accent-ink hover:underline max-md:min-h-11">{id}</Link>
            ))}
          </div>
          {shown.mayEdit && (
            <div>
              <Button icon={PencilSimpleIcon} onClick={() => setEditing(true)} className="max-md:h-11">{t("Edit")}</Button>
            </div>
          )}
          {shown.history.length > 0 && (
            <DisclosurePanel title={t("History")} summary={t("{count} revisions", { count: shown.history.length })}>
              <div className="px-4 pb-2">
                <RevisionList idBase={`review-settings-${repo}`} revisions={shown.history}
                  rollback={shown.mayEdit ? async (rev, note) => savedOrThrow(await api.reviewSettings.rollback(repo, { rev, note })) : undefined} />
              </div>
            </DisclosurePanel>
          )}
        </div>
      )}
    </Section>
  );
}

function ReviewSettingsEditor({ s, onClose }: { s: RepoReviewSettings; onClose: () => void }) {
  const api = useApi();
  const write = useWrite();
  const [text, setText] = useState(s.instructions);
  const [format, setFormat] = useState<ReviewFormat>(s.format);
  const [baseRev, setBaseRev] = useState(s.rev);
  const [reply, setReply] = useState<PromptCheckReply | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const set = <K extends keyof ReviewFormat>(k: K, v: ReviewFormat[K]) => setFormat((f) => ({ ...f, [k]: v }));
  const unchanged = text.trim() === s.instructions.trim() && (Object.keys(format) as (keyof ReviewFormat)[]).every((k) => format[k] === s.format[k]);
  const review = () => void write.run("check", async () => {
    setNotice(null);
    setReply(await api.reviewSettings.check(s.repo, { instructions: text, format, note: "", baseRev }));
  });
  const save = (note: string) => void write.run("save", async () => {
    try {
      const r = await api.reviewSettings.save(s.repo, { instructions: text, format, note, baseRev });
      if (!r.ok) {
        setReply((old) => ({ ok: false, problems: r.problems, diff: old?.diff ?? [], version: null }));
        return;
      }
      onClose();
    } catch (e) {
      if (!isConflict(e)) throw e;
      const fresh = await api.reviewSettings.get(s.repo);
      setBaseRev(fresh.rev);
      setReply(null);
      setNotice(t("Someone saved r{rev} meanwhile. Review your changes against it.", { rev: fresh.rev ?? "" }));
    }
  });
  if (reply) return <ReviewStep reply={reply} onBack={() => setReply(null)} onSave={save} busy={write.busy === "save"} error={write.error} />;
  return (
    <div className="flex flex-col gap-3">
      {notice && <p role="alert" className="rounded border border-warn/40 bg-warn/10 px-3 py-2 text-sm">{notice}</p>}
      <label className="flex flex-col gap-1 text-xs text-ink/60">
        <span className="flex items-baseline justify-between gap-2">
          <span>{t("Review instructions (Markdown)")}</span>
          <span className="num">{text.length} / {INSTRUCTIONS_MAX}</span>
        </span>
        <Textarea autoFocus value={text} maxLength={INSTRUCTIONS_MAX} rows={6} onChange={(e) => setText(e.target.value)} className="resize-y [field-sizing:content]" />
      </label>
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 text-xs text-ink/60">{t("Posting")}</legend>
        <CheckRow checked={format.inline} onChange={(v) => set("inline", v)} title={t("Inline comments on the diff")} />
        <CheckRow checked={format.suggestions} onChange={(v) => set("suggestions", v)} title={t("Suggested changes")} />
        <CheckRow checked={format.checked} onChange={(v) => set("checked", v)} title={t("What was checked, folded")} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 py-1.5 text-sm">
          <span>{t("Lowest severity posted")}</span>
          <Segmented label={t("Lowest severity posted")} value={format.minSeverity} onChange={(v) => set("minSeverity", v)}
            options={(["low", "medium", "high"] as const).map((v) => ({ value: v, label: severityLabel(v) }))} />
        </div>
      </fieldset>
      <ErrorLine error={write.error} />
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onClose} className="max-md:h-11">{t("Cancel")}</Button>
        <Button variant="primary" disabled={unchanged} loading={write.busy === "check"} onClick={review} className="max-md:h-11">{t("Review changes")}</Button>
      </div>
    </div>
  );
}
