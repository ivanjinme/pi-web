"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useI18n } from "@/hooks/useI18n";
import { netCounts, type TurnChange, type TurnChangeRow, type TurnChangeSection, type TurnFileChange, type TurnFileTarget } from "@/lib/turn-changes";
import "./ArtifactChanges.css";

export interface ArtifactChangesProps {
  turns: TurnChange[];
  target?: (TurnFileTarget & { requestId: number }) | null;
  active?: boolean;
  onTargetHandled: (requestId: number) => void;
}

const COPY = {
  en: {
    all: "All", latest: "Latest", scope: "Change scope", files: "files", turn: "Turn",
    edit: "Edit", more: "Show more rows", historical: "Recorded excerpts · net diff unavailable", emptyFile: "Empty file", emptyDeleted: "Empty file deleted",
    replacement: "Replacement text · original line numbers unavailable", unavailable: "Content not recorded",
    empty: "No recorded edits or writes yet.",
    note: "Shows the net change to files touched by edit or write. Changes to those files from other sources may be included.",
  },
  "zh-CN": {
    all: "全部", latest: "最近一轮", scope: "变更范围", files: "个文件", turn: "轮次",
    edit: "编辑", more: "展开更多行", historical: "改动片段 · 无法还原净差异", emptyFile: "空文件", emptyDeleted: "空文件已删除",
    replacement: "替换片段 · 无原始行号", unavailable: "未记录内容",
    empty: "暂无已记录的编辑或写入。",
    note: "显示 edit 或 write 触及文件的净变化，可能包含这些文件的其他改动。",
  },
};
type Copy = typeof COPY.en;

function Stats({ files }: { files: TurnFileChange[] }) {
  const counts = netCounts(files);
  if (!counts || !(counts.added || counts.removed)) return null;
  return (
    <span className="artifact-changes-stats" title="edit">
      <span className="artifact-changes-added">+{counts.added}</span>{" "}
      <span className="artifact-changes-removed">−{counts.removed}</span>
    </span>
  );
}

function Section({ section, copy }: { section: TurnChangeSection; copy: Copy }) {
  const [expanded, setExpanded] = useState(false);
  const rows: TurnChangeRow[] = section.kind !== "write" ? section.rows :
    (!section.content ? [] : section.content.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")).map((text, index) => ({
      kind: "context", oldNo: null, newNo: index + 1, text,
    }));
  const visible = expanded ? rows : rows.slice(0, 120);
  const label = section.kind === "write" ? (section.content === undefined ? copy.unavailable : section.content === "" ? copy.emptyFile : null)
    : section.kind === "replacement" ? (section.emptyDeleted ? copy.emptyDeleted : rows.length ? copy.replacement : copy.unavailable) : copy.edit;
  return (
    <section className="artifact-changes-section">
      {label && <div className="artifact-changes-section-label">{label}</div>}
      <div className="artifact-changes-table">
        {visible.map((row, index) => row.kind === "hunk" ? (
          <div key={index} className="artifact-changes-hunk" style={{ "--i": index } as CSSProperties}>{row.text}</div>
        ) : (
          <div key={index} className={`artifact-changes-line artifact-changes-line-${row.kind}`} style={{ "--i": index } as CSSProperties}>
            <span className="artifact-changes-gutter">{row.oldNo ?? ""}</span>
            <span className="artifact-changes-gutter">{row.newNo ?? ""}</span>
            <span className="artifact-changes-code">{row.kind === "added" ? "+" : row.kind === "removed" ? "−" : " "} {row.text}</span>
          </div>
        ))}
      </div>
      {!expanded && rows.length > 120 && (
        <button type="button" className="artifact-changes-more" onClick={() => setExpanded(true)}>{copy.more} ({rows.length - 120})</button>
      )}
    </section>
  );
}

function FileCard({ file, turnId, defaultOpen, copy }: { file: TurnFileChange; turnId: string; defaultOpen: boolean; copy: Copy }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details className="artifact-changes-card" data-turn-id={turnId} data-file-path={file.path} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="artifact-changes-file-head">
        <svg className="artifact-changes-file-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" /><path d="M14 2v6h6" />
        </svg>
        <span className="artifact-changes-path" title={file.path}>{`\u200e${file.path}`}</span>
        <Stats files={[file]} />
        <span className="artifact-changes-chevron" aria-hidden="true">›</span>
      </summary>
      <div className="artifact-changes-card-body">
        {file.partial && <div className="artifact-changes-section-label">{copy.historical}</div>}
        {file.sections.map((section) => <Section key={section.toolCallId} section={section} copy={copy} />)}
      </div>
    </details>
  );
}

export function ArtifactChanges({ turns, target, active = true, onTargetHandled }: ArtifactChangesProps) {
  const { locale } = useI18n();
  const copy = locale === "zh-CN" ? COPY["zh-CN"] : COPY.en;
  const [scope, setScope] = useState<"all" | "latest">("all");
  const rootRef = useRef<HTMLDivElement>(null);
  const latest = turns.at(-1);
  const visibleTurns = scope === "latest" ? turns.slice(-1) : turns;
  const files = visibleTurns.flatMap((turn) => turn.files);

  useEffect(() => {
    if (!active || !target) return;
    const turn = turns.find(turn => turn.id === target.turnId);
    if (!turn) return;
    if (scope === "latest" && turn !== latest) {
      setScope("all");
      return;
    }
    let cancelled = false;
    const frame = requestAnimationFrame(async () => {
      // 首次展开时侧栏还很窄，标题和说明换行会改变目标上方的高度。
      const panel = rootRef.current?.closest(".right-panel-container");
      const resizing = panel?.getAnimations().filter(animation => animation instanceof CSSTransition &&
        (animation.transitionProperty === "width" || animation.transitionProperty === "min-width"));
      if (resizing?.length) await Promise.allSettled(resizing.map(animation => animation.finished));
      if (cancelled) return;
      const card = Array.from(rootRef.current?.querySelectorAll<HTMLDetailsElement>("details[data-turn-id]") ?? [])
        .find(element => element.dataset.turnId === target.turnId && element.dataset.filePath === target.path);
      if (!card) return;
      card.open = true;
      const head = card.querySelector("summary")!;
      head.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      head.classList.remove("artifact-changes-flash");
      void head.offsetWidth;
      head.classList.add("artifact-changes-flash");
      onTargetHandled(target.requestId);
    });
    return () => { cancelled = true; cancelAnimationFrame(frame); };
  }, [active, target, turns, latest, scope, onTargetHandled]);

  return (
    <div className="artifact-changes" ref={rootRef}>
      <div className="artifact-changes-head">
        <span className="artifact-changes-summary">{files.length} {copy.files} <Stats files={files} /></span>
        <fieldset className="artifact-changes-scope" aria-label={copy.scope}>
          <button type="button" aria-pressed={scope === "all"} onClick={() => setScope("all")}>{copy.all}</button>
          <button type="button" aria-pressed={scope === "latest"} onClick={() => setScope("latest")}>{copy.latest}</button>
        </fieldset>
      </div>
      <div className="artifact-changes-scroll">
        {files.length === 0 && <div className="artifact-changes-empty">{copy.empty}</div>}
        {[...turns].reverse().map((turn, turnIndex) => (
          <div className="artifact-changes-turn" key={turn.id} hidden={scope === "latest" && turn !== latest}>
            <div className="artifact-changes-turn-head"><span>{copy.turn} {turn.turnIndex + 1}</span><Stats files={turn.files} /></div>
            {turn.files.map((file, fileIndex) => <FileCard key={file.path} turnId={turn.id} file={file} defaultOpen={turnIndex === 0 && fileIndex === 0} copy={copy} />)}
          </div>
        ))}
        <p className="artifact-changes-note">{copy.note}</p>
      </div>
    </div>
  );
}
