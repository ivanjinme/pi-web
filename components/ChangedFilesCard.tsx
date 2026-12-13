"use client";

import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { getFileName } from "@/lib/file-paths";
import type { TurnChange, TurnChangeRow, TurnFileChange, TurnFileTarget } from "@/lib/turn-changes";
import { getFileIcon } from "./FileIcons";
import "./TurnTailCards.css";

const COLLAPSED_FILES = 4;
const PREVIEW_LINES = 80;
const PREVIEW_DELAY = 500;

type Preview = { path: string; rows: TurnChangeRow[]; style: CSSProperties };

function Counts({ added, removed, locale }: { added: number; removed: number; locale: string }) {
  return (
    <span className="turn-tail-counts">
      <span className="turn-tail-added">+{added.toLocaleString(locale)}</span>
      <span className="turn-tail-removed">−{removed.toLocaleString(locale)}</span>
    </span>
  );
}

export function ChangedFilesCard({ change, onOpenChanges }: {
  change: TurnChange;
  onOpenChanges: (target: TurnFileTarget) => void;
}) {
  const { locale, t } = useI18n();
  const listId = useId();
  const detailId = useId();
  const [expanded, setExpanded] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const clearTimer = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const dismissPreview = useCallback(() => {
    clearTimer();
    setPreview(null);
  }, [clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);
  useEffect(() => {
    if (!preview) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // 先关闭预览，别让同一次按键触发全局停止。
      event.stopImmediatePropagation();
      dismissPreview();
    };
    const scroll = (event: Event) => { if (event.target !== previewRef.current) dismissPreview(); };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", dismissPreview);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", dismissPreview);
    };
  }, [preview, dismissPreview]);

  function enterPreview(event: PointerEvent<HTMLButtonElement>, file: TurnFileChange) {
    if (event.pointerType !== "mouse" && event.pointerType !== "pen") return;
    clearTimer();
    if (preview?.path === file.path) return;
    setPreview(null);
    if (!file.sections.some(section => section.kind !== "write" && section.rows.length)) return;
    const anchor = event.currentTarget;
    timer.current = setTimeout(() => {
      timer.current = null;
      const { left, width, top, bottom } = anchor.getBoundingClientRect();
      const above = top - 8;
      const below = window.innerHeight - bottom - 8;
      const placeAbove = below < 420 && above > below;
      const maxHeight = Math.min(420, placeAbove ? above : below);
      if (maxHeight < 48) return;
      const inset = Math.min(24, width / 12);
      const previewWidth = Math.min(width - inset * 2, window.innerWidth - 16);
      // 仅预览补丁或替换片段，不把 write 全文当作差异。
      const rows: TurnChangeRow[] = [];
      for (const section of file.sections) {
        if (section.kind === "write") continue;
        for (const row of section.rows) {
          if (row.kind !== "hunk") rows.push(row);
          if (rows.length >= PREVIEW_LINES) break;
        }
        if (rows.length >= PREVIEW_LINES) break;
      }
      setPreview({ path: file.path, rows, style: {
        left: Math.max(8, Math.min(left + inset, window.innerWidth - previewWidth - 8)),
        width: previewWidth,
        maxHeight,
        ...(placeAbove ? { bottom: window.innerHeight - top } : { top: bottom }),
      } });
    }, PREVIEW_DELAY);
  }

  function leavePreview() {
    clearTimer();
    if (preview) timer.current = setTimeout(dismissPreview, 120);
  }

  function openFile(file: TurnFileChange) {
    dismissPreview();
    onOpenChanges({ turnId: change.id, path: file.path });
  }

  const [firstFile] = change.files;
  if (!firstFile) return null;
  const count = change.files.length;
  const singleFile = count === 1;
  const hasEdits = change.files.some(file => file.sections.some(section => section.kind !== "write"));
  const name = getFileName(firstFile.path);
  const rows = expanded ? change.files : change.files.slice(0, COLLAPSED_FILES);
  const previewHint = <span className="turn-tail-preview-hint" aria-hidden="true">{t("chat.previewInSidebar")}</span>;
  function summary(files: TurnFileChange[], added: number, removed: number) {
    if (added + removed > 0) return <Counts added={added} removed={removed} locale={locale} />;
    if (files.some(file => file.partial || file.added || file.removed)) return t("chat.changePartial");
    const sections = files.flatMap(file => file.sections);
    if (files.every(file => file.emptyDeleted)) return t("chat.changeEmptyDeleted");
    if (sections.some(section => section.kind === "replacement" && section.rows.length)) return t("chat.changeReplacement");
    if (sections.some(section => section.kind === "write" && section.content !== undefined)) return t("chat.changeWrittenContent");
    return t("chat.changeNoPreview");
  }

  return (
    <div className="turn-tail-changes" data-single={singleFile || undefined}>
      <button type="button" className="turn-tail-card-row" data-previewable
        aria-label={singleFile ? t("chat.openChangedFile", { name: firstFile.path }) : t("chat.openChangedFiles")}
        aria-describedby={detailId}
        onClick={() => openFile(firstFile)}
        onPointerEnter={singleFile ? (event) => enterPreview(event, firstFile) : undefined}
        onPointerLeave={singleFile ? leavePreview : undefined}>
        <span className="turn-tail-tile" aria-hidden="true">
          {singleFile ? getFileIcon(name, 20) : (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="m8 8-4 4 4 4m8-8 4 4-4 4m-3-10-2 12" />
            </svg>
          )}
        </span>
        <span className="turn-tail-details">
          <span className="turn-tail-title" dir="auto">
            {singleFile ? t(hasEdits ? "chat.changeEditedFile" : "chat.changeWrittenFile", { name }) : t("chat.changeFileCount", { count })}
          </span>
          <span className="turn-tail-secondary">
            <span id={detailId} className="turn-tail-detail">
              {summary(change.files, change.added, change.removed)}
            </span>
            {previewHint}
          </span>
        </span>
      </button>
      {!singleFile && (
        <ul className="turn-tail-change-list" id={listId} role="list">
          {rows.map((file, index) => (
            <li key={file.path}>
              <button type="button" className="turn-tail-change-row" data-previewable
                aria-label={t("chat.openChangedFile", { name: file.path })}
                aria-describedby={`${listId}-${index}`}
                onClick={() => openFile(file)}
                onPointerEnter={(event) => enterPreview(event, file)}
                onPointerLeave={leavePreview}>
                <span className="turn-tail-change-path" dir="auto">{file.path}</span>
                <span className="turn-tail-secondary">
                  <span className="turn-tail-detail" id={`${listId}-${index}`}>
                    {summary([file], file.added, file.removed)}
                  </span>
                  {previewHint}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {count > COLLAPSED_FILES && (
        <button type="button" className="turn-tail-fold turn-tail-changes-fold" aria-expanded={expanded} aria-controls={listId}
          aria-label={t(expanded ? "chat.collapseChangedFiles" : "chat.expandChangedFiles", { count })}
          onClick={() => { dismissPreview(); setExpanded((value) => !value); }}>
          {t(expanded ? "chat.collapseTailFiles" : "chat.allTailFiles", { count })}
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" data-expanded={expanded || undefined}>
            <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
      {preview && createPortal(
        <div className="turn-tail-diff-preview" style={preview.style} ref={previewRef}
          onPointerEnter={clearTimer} onPointerLeave={leavePreview}>
          <div className="turn-tail-diff-path" dir="auto">{preview.path}</div>
          {preview.rows.map((row, index) => (
            <div key={index} className="turn-tail-diff-line" data-kind={row.kind}>
              {row.kind === "added" ? "+" : row.kind === "removed" ? "−" : " "} {row.text}
            </div>
          ))}
        </div>, document.body,
      )}
    </div>
  );
}
