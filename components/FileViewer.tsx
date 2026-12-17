"use client";

import { lazy, Suspense, useEffect, useState, useRef, useCallback, useMemo, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import {
  Prism as SyntaxHighlighter,
  createElement as renderSyntaxNode,
  type SyntaxHighlighterProps,
} from "react-syntax-highlighter";
import { vs } from "react-syntax-highlighter/dist/cjs/styles/prism";
import { vscDarkPlus } from "react-syntax-highlighter/dist/cjs/styles/prism";
import ReactMarkdown from "react-markdown";
import { useTheme } from "@/hooks/useTheme";
import {
  DOCX_PREVIEW_MAX_BYTES,
  getFileExt,
  isAudioPath,
  isDocumentPreviewPath,
  isImagePath,
} from "@/lib/file-types";
import { encodeFilePathForApi, getFileDirectory, getFileName, getRelativeFilePath, normalizeFilePathSlashes } from "@/lib/file-paths";
import { resolveLocalFileHref } from "@/lib/file-links";
import { markdownPreviewRehypePlugins, markdownPreviewRemarkPlugins, markdownUrlTransform } from "@/lib/markdown";
import { CodeBlock, MermaidBlock } from "./MermaidBlock";
import { parseUnifiedPatch } from "@/lib/patch";
import type { GitFileDiffResponse } from "@/lib/git-types";
import { useI18n } from "@/hooks/useI18n";
import { MarkdownEditor } from "./MarkdownEditor";
import { useFileDraft } from "@/hooks/useFileDraft";
import type { FileDraftCoordinator } from "@/lib/file-draft";
import { markdownFallbackReason } from "@/lib/markdown-editing";
import { apiUrl } from "@/lib/api-base";
import { apiFetch } from "@/lib/api-fetch";
import { createEventStream, type EventStreamLike } from "@/lib/event-stream";
import { ResourceDownloadButton } from "./ResourceDownloadButton";
import { useResourceUrl } from "@/hooks/useResourceUrl";
import { ResourceImage } from "./ResourceImage";

const SourceEditor = lazy(() => import("./SourceEditor").then(({ SourceEditor }) => ({ default: SourceEditor })));

interface Props {
  filePath: string;
  active?: boolean;
  cwd?: string;
  sourceSessionId?: string | null;
  onOpenFile?: (filePath: string) => void;
  onMentionLines?: (relativePath: string, startLine: number, endLine: number) => void;
  gitRefreshKey?: number;
  initialDisplayMode?: DisplayMode;
  diffRequest?: number;
  explorerToggle?: ReactNode;
  fileDrafts: FileDraftCoordinator;
}

type DisplayMode = "source" | "preview" | "diff";

const SOURCE_HIGHLIGHT_MAX_LINES = 1_000;

const DISPLAY_MODE_LABELS: Record<DisplayMode, string> = {
  source: "Source",
  preview: "Preview",
  diff: "Git Diff",
};

const FILE_CODE_STYLE: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: 13,
  lineHeight: 1.6,
};

const FILE_LINE_NUMBER_STYLE: CSSProperties = {
  width: 48,
  minWidth: 48,
  padding: "0 10px",
  textAlign: "right",
  color: "var(--text-dim)",
  background: "var(--bg-panel)",
  borderRight: "1px solid var(--border)",
  fontFamily: "var(--font-mono)",
  fontSize: 11,
  fontStyle: "normal",
  fontVariantNumeric: "tabular-nums",
  lineHeight: "20.8px",
  userSelect: "none",
  flexShrink: 0,
  verticalAlign: "top",
};

type SourceCodeRendererProps = Parameters<NonNullable<SyntaxHighlighterProps["renderer"]>>[0] & {
  wrapLines: boolean;
};

interface SelectedLineRange {
  startLine: number;
  endLine: number;
}

function MentionIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </svg>
  );
}

function closestSourceLine(node: Node): HTMLElement | null {
  const element = node.nodeType === Node.ELEMENT_NODE
    ? node as Element
    : node.parentElement;
  return element?.closest<HTMLElement>(".file-source-line[data-line-number]") ?? null;
}

function getSelectedSourceLineRange(root: HTMLElement, selection: Selection | null): SelectedLineRange | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;

  let startElement = closestSourceLine(range.startContainer);
  let endElement = closestSourceLine(range.endContainer);
  if (!startElement || !endElement || !root.contains(startElement) || !root.contains(endElement)) return null;

  let startLine = Number(startElement.dataset.lineNumber);
  let endLine = Number(endElement.dataset.lineNumber);
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) return null;

  if (startLine < endLine) {
    // Browser ranges can start at the end of the preceding line or end at the
    // start of the following line. Exclude either boundary line when none of
    // its source text is actually selected.
    const startContent = startElement.querySelector<HTMLElement>(".file-source-line-content");
    if (startContent?.contains(range.startContainer)) {
      const selectedSuffix = document.createRange();
      selectedSuffix.selectNodeContents(startContent);
      selectedSuffix.setStart(range.startContainer, range.startOffset);
      if (selectedSuffix.toString().length === 0) {
        const nextLine = startElement.nextElementSibling;
        if (nextLine instanceof HTMLElement && nextLine.matches(".file-source-line[data-line-number]")) {
          startElement = nextLine;
          startLine = Number(startElement.dataset.lineNumber);
        }
      }
    }

    const endContent = endElement.querySelector<HTMLElement>(".file-source-line-content");
    if (endContent?.contains(range.endContainer)) {
      const selectedPrefix = document.createRange();
      selectedPrefix.selectNodeContents(endContent);
      selectedPrefix.setEnd(range.endContainer, range.endOffset);
      if (selectedPrefix.toString().length === 0) {
        const previousLine = endElement.previousElementSibling;
        if (previousLine instanceof HTMLElement && previousLine.matches(".file-source-line[data-line-number]")) {
          endElement = previousLine;
          endLine = Number(endElement.dataset.lineNumber);
        }
      }
    }
  }

  if (startLine > endLine) return null;
  return { startLine, endLine };
}

function SourceCodeRenderer({ rows, stylesheet, useInlineStyles, wrapLines }: SourceCodeRendererProps) {
  return rows.map((row, lineIndex) => {
    const children = row.children ?? [];
    const firstChildClasses = children[0]?.properties?.className;
    const hasLineNumber = Array.isArray(firstChildClasses)
      && firstChildClasses.includes("react-syntax-highlighter-line-number");
    const lineNumberNode = hasLineNumber ? children[0] : null;
    const contentNodes = hasLineNumber ? children.slice(1) : children;

    return (
      <span
        className="file-source-line"
        data-line-number={lineIndex + 1}
        key={`source-line-${lineIndex}`}
        style={{ display: "flex", minWidth: "100%" }}
      >
        {lineNumberNode && renderSyntaxNode({
          node: lineNumberNode,
          stylesheet,
          useInlineStyles,
          key: `source-line-number-${lineIndex}`,
        })}
        <span
          className="file-source-line-content"
          style={{
            flex: "1 1 auto",
            minWidth: 0,
            overflowWrap: wrapLines ? "anywhere" : "normal",
            whiteSpace: wrapLines ? "pre-wrap" : "pre",
          }}
        >
          {contentNodes.map((node, tokenIndex) => renderSyntaxNode({
            node,
            stylesheet,
            useInlineStyles,
            key: `source-token-${lineIndex}-${tokenIndex}`,
          }))}
        </span>
      </span>
    );
  });
}

function getFileApiUrl(
  filePath: string,
  type: "read" | "download" | "meta" | "preview" | "watch",
  sourceSessionId?: string | null,
  params: Record<string, string | number | undefined> = {},
): string {
  const encoded = encodeFilePathForApi(filePath);
  const searchParams = new URLSearchParams({ type });
  if (sourceSessionId) searchParams.set("sessionId", sourceSessionId);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) searchParams.set(key, String(value));
  }
  return apiUrl(`/files/${encoded}?${searchParams.toString()}`);
}

function DownloadLink({ filePath, sourceSessionId }: { filePath: string; sourceSessionId?: string | null }) {
  const { t } = useI18n();
  return (
    <ResourceDownloadButton filePath={filePath} sessionId={sourceSessionId}
      title={t("i18n.downloadFile")}
      aria-label={t("i18n.downloadFile")}
      className="file-viewer-icon-button"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
        <polyline points="7 10 12 15 17 10" />
        <line x1="12" y1="15" x2="12" y2="3" />
      </svg>
    </ResourceDownloadButton>
  );
}

type DiffLine = {
  type: "unchanged" | "removed" | "added";
  text: string;
  oldLineNo: number | null;
  newLineNo: number | null;
};

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function diffLines(patch: string): DiffLine[] {
  const files = parseUnifiedPatch(patch);
  if (!files) return [];

  return files.flatMap((file) => file.rows.flatMap((row): DiffLine[] => {
    if (row.type === "hunk") return [];
    if (row.left.type === "context" && row.right.type === "context") {
      return [{
        type: "unchanged",
        text: row.right.text,
        oldLineNo: row.left.lineNo,
        newLineNo: row.right.lineNo,
      }];
    }

    const lines: DiffLine[] = [];
    if (row.left.type === "removed") {
      lines.push({
        type: "removed",
        text: row.left.text,
        oldLineNo: row.left.lineNo,
        newLineNo: null,
      });
    }
    if (row.right.type === "added") {
      lines.push({
        type: "added",
        text: row.right.text,
        oldLineNo: null,
        newLineNo: row.right.lineNo,
      });
    }
    return lines;
  }));
}

function DiffView({ patch }: { patch: string }) {
  const { t } = useI18n();
  const diff = diffLines(patch);

  const hasChanges = diff.some((l) => l.type !== "unchanged");
  if (!hasChanges) {
    return (
      <div style={{ padding: "12px 16px", fontSize: 12, color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>
        {t("i18n.noChanges")}
      </div>
    );
  }

  // Render with context: show 3 lines around each change, collapse the rest
  const CONTEXT = 3;
  const changed = new Set(diff.flatMap((l, i) => (l.type !== "unchanged" ? [i] : [])));
  const visible = new Set<number>();
  for (const ci of changed) {
    for (let j = Math.max(0, ci - CONTEXT); j <= Math.min(diff.length - 1, ci + CONTEXT); j++) {
      visible.add(j);
    }
  }

  const segments: Array<{ hidden: true; count: number } | { hidden: false; lines: DiffLine[] }> = [];
  let i = 0;
  while (i < diff.length) {
    if (visible.has(i)) {
      const block: DiffLine[] = [];
      while (i < diff.length && visible.has(i)) {
        block.push(diff[i]);
        i++;
      }
      segments.push({ hidden: false, lines: block });
    } else {
      let count = 0;
      while (i < diff.length && !visible.has(i)) {
        count++;
        i++;
      }
      segments.push({ hidden: true, count });
    }
  }

  return (
    <div
      className="file-diff-view"
      style={{
        width: "max-content",
        minWidth: "100%",
        ...FILE_CODE_STYLE,
      }}
    >
      {segments.map((seg, si) => {
        if (seg.hidden) {
          const result = (
            <div
              key={si}
              style={{
                padding: "2px 16px",
                color: "var(--text-dim)",
                background: "var(--bg-panel)",
                fontSize: 11,
                borderTop: "1px solid var(--border)",
                borderBottom: "1px solid var(--border)",
              }}
            >
              ... {seg.count} unchanged lines ...
            </div>
          );
          return result;
        }
        const lines = seg.lines.map((line, li) => {
          const bg =
            line.type === "added"
              ? "rgba(0,200,80,0.12)"
              : line.type === "removed"
              ? "rgba(240,60,60,0.14)"
              : "transparent";
          const prefix =
            line.type === "added" ? "+" : line.type === "removed" ? "-" : " ";
          const prefixColor =
            line.type === "added" ? "#4ade80" : line.type === "removed" ? "#f87171" : "var(--text-dim)";

          return (
            <div
              key={li}
              className="file-diff-line"
              style={{
                display: "flex",
                minWidth: "100%",
                background: bg,
                borderLeft: line.type === "added"
                  ? "3px solid #4ade80"
                  : line.type === "removed"
                  ? "3px solid #f87171"
                  : "3px solid transparent",
              }}
            >
              <span
                style={FILE_LINE_NUMBER_STYLE}
              >
                {line.type === "removed" ? line.oldLineNo : line.newLineNo}
              </span>
              <span
                style={{
                  minWidth: 16,
                  padding: "0 6px",
                  color: prefixColor,
                  userSelect: "none",
                  flexShrink: 0,
                  fontWeight: 600,
                }}
              >
                {prefix}
              </span>
              <span
                className="file-diff-line-content"
                style={{
                  flexShrink: 0,
                  padding: "0 8px 0 0",
                  whiteSpace: "pre",
                  color: "var(--text)",
                }}
              >
                {line.text || "\u00a0"}
              </span>
            </div>
          );
        });
        return <div key={si}>{lines}</div>;
      })}
    </div>
  );
}

interface MediaRevision {
  mtime: string;
  size: number;
}

function FileViewerToolbar({ filePath, cwd, explorerToggle, children }: Pick<Props, "filePath" | "cwd" | "explorerToggle"> & { children?: ReactNode }) {
  const path = getRelativeFilePath(filePath, cwd);
  return (
    <div className="file-viewer-toolbar">
      <div className="file-viewer-toolbar-content">
        <span className="file-viewer-path" title={filePath}>
          <span>{normalizeFilePathSlashes(path).replace(/\//g, " › ")}</span>
        </span>
        {children}
      </div>
      {explorerToggle && <div className="file-viewer-explorer-action">{explorerToggle}</div>}
    </div>
  );
}

function ImageViewer({ filePath, active = true, cwd, sourceSessionId, explorerToggle }: Omit<Props, "fileDrafts">) {
  const hasSubscribedRef = useRef(false);
  const { t } = useI18n();
  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventStreamLike | null>(null);
  const revisionRef = useRef<MediaRevision | null>(null);

  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  useEffect(() => {
    setBust(0);
    setSize(null);
    setNaturalSize(null);
    setError(null);
    revisionRef.current = null;
    hasSubscribedRef.current = false;
  }, [filePath, sourceSessionId]);

  useEffect(() => {
    setWatching(false);
    if (!active) return;

    const es = createEventStream(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    // A prior subscription may have closed before establishing its revision.
    const reconnect = hasSubscribedRef.current;
    hasSubscribedRef.current = true;
    const updateRevision = (e: Event) => {
      const revision = JSON.parse((e as MessageEvent).data) as MediaRevision;
      const previous = revisionRef.current;
      revisionRef.current = revision;
      if (previous?.mtime === revision.mtime && previous.size === revision.size) return;
      setSize(revision.size);
      if (!previous && !reconnect) return;
      setError(null);
      setBust((b) => b + 1);
    };
    es.addEventListener("connected", (e) => {
      updateRevision(e);
      setWatching(true);
    });
    es.addEventListener("change", updateRevision);
    es.addEventListener("error", () => setWatching(false));
    es.onerror = () => setWatching(false);

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [active, filePath, sourceSessionId]);

  const resource = useResourceUrl({ filePath, kind: "read", sessionId: sourceSessionId, revision: bust });
  const src = resource.url;
  const resourceError = error ?? resource.error;

  const formatSizeStr = size != null ? formatSize(size) : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <FileViewerToolbar filePath={filePath} cwd={cwd} explorerToggle={explorerToggle}>
        <span className="file-viewer-meta">{ext || "image"}</span>
        {naturalSize && <span className="file-viewer-meta">{naturalSize.w} × {naturalSize.h}</span>}
        {formatSizeStr && <span className="file-viewer-meta">{formatSizeStr}</span>}
        <span
          title={watching ? t("i18n.liveSync") : t("i18n.notWatching")}
          style={{ display: "flex", alignItems: "center", gap: 4, color: watching ? "#4ade80" : "var(--text-dim)" }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: watching ? "#4ade80" : "var(--border)",
              display: "inline-block",
              boxShadow: watching ? "0 0 4px #4ade80" : "none",
            }}
          />
          {watching ? "live" : "static"}
        </span>
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
      </FileViewerToolbar>
      <div
        style={{
          flex: 1,
          overflow: "auto",
          background: "var(--bg-panel)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 16,
          backgroundImage:
            "linear-gradient(45deg, var(--bg) 25%, transparent 25%), linear-gradient(-45deg, var(--bg) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--bg) 75%), linear-gradient(-45deg, transparent 75%, var(--bg) 75%)",
          backgroundSize: "16px 16px",
          backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
        }}
      >
        {resourceError ? (
          <div style={{ color: "#f87171", fontSize: 13 }}>
            {resourceError} <button onClick={() => { setError(null); resource.refresh(); }}>{t("i18n.refresh")}</button>
          </div>
        ) : src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={src}
            alt={filePath}
            onLoad={(e) => {
              const img = e.currentTarget;
              setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
            }}
            onError={() => setError("Failed to load image")}
            style={{
              maxWidth: "100%",
              maxHeight: "100%",
              objectFit: "contain",
              boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return "";
  const totalSeconds = Math.round(seconds);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function AudioViewer({ filePath, active = true, cwd, sourceSessionId, explorerToggle }: Omit<Props, "fileDrafts">) {
  const hasSubscribedRef = useRef(false);
  const { t } = useI18n();
  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventStreamLike | null>(null);
  const revisionRef = useRef<MediaRevision | null>(null);

  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  useEffect(() => {
    setBust(0);
    setSize(null);
    setDuration(null);
    setError(null);
    revisionRef.current = null;
    hasSubscribedRef.current = false;
  }, [filePath, sourceSessionId]);

  useEffect(() => {
    setWatching(false);
    if (!active) return;

    const es = createEventStream(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    // A prior subscription may have closed before establishing its revision.
    const reconnect = hasSubscribedRef.current;
    hasSubscribedRef.current = true;
    const updateRevision = (e: Event) => {
      const revision = JSON.parse((e as MessageEvent).data) as MediaRevision;
      const previous = revisionRef.current;
      revisionRef.current = revision;
      if (previous?.mtime === revision.mtime && previous.size === revision.size) return;
      setSize(revision.size);
      if (!previous && !reconnect) return;
      setDuration(null);
      setError(null);
      setBust((b) => b + 1);
    };
    es.addEventListener("connected", (e) => {
      updateRevision(e);
      setWatching(true);
    });
    es.addEventListener("change", updateRevision);
    es.addEventListener("error", () => setWatching(false));
    es.onerror = () => setWatching(false);

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [active, filePath, sourceSessionId]);

  const resource = useResourceUrl({ filePath, kind: "read", sessionId: sourceSessionId, revision: bust }, { native: true });
  const src = resource.url;
  const resourceError = error ?? resource.error;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <FileViewerToolbar filePath={filePath} cwd={cwd} explorerToggle={explorerToggle}>
        <span className="file-viewer-meta">{ext || "audio"}</span>
        {duration != null && <span className="file-viewer-meta">{formatDuration(duration)}</span>}
        {size != null && <span>{formatSize(size)}</span>}
        <span
          title={watching ? t("i18n.liveSync") : t("i18n.notWatching")}
          style={{ display: "flex", alignItems: "center", gap: 4, color: watching ? "#4ade80" : "var(--text-dim)" }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: watching ? "#4ade80" : "var(--border)",
              display: "inline-block",
              boxShadow: watching ? "0 0 4px #4ade80" : "none",
            }}
          />
          {watching ? "live" : "static"}
        </span>
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
      </FileViewerToolbar>
      <div
        style={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          background: "var(--bg-panel)",
        }}
      >
        <div style={{ width: "min(680px, 100%)" }}>
          {resourceError && (
            <div style={{ color: "#f87171", fontSize: 13, marginBottom: 12, textAlign: "center" }}>
              {resourceError} <button onClick={() => { setError(null); resource.refresh(); }}>{t("i18n.refresh")}</button>
            </div>
          )}
          <audio
            key={src}
            controls
            preload="metadata"
            src={src}
            onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
            onError={() => setError("Failed to load audio")}
            style={{ width: "100%" }}
          />
        </div>
      </div>
    </div>
  );
}

function DocumentViewer({ filePath, active = true, cwd, sourceSessionId, explorerToggle }: Omit<Props, "fileDrafts">) {
  const hasSubscribedRef = useRef(false);
  const { t } = useI18n();
  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventStreamLike | null>(null);
  const revisionRef = useRef<MediaRevision | null>(null);

  const ext = getFileExt(filePath);
  const isPdf = ext === "pdf";
  const resource = useResourceUrl({ filePath, kind: isPdf ? "read" : "preview", sessionId: sourceSessionId, revision: bust }, { native: isPdf });
  const previewUrl = resource.url;
  const resourceError = error ?? resource.error;

  const refreshMetadata = useCallback((signal: AbortSignal) => {
    void apiFetch(getFileApiUrl(filePath, "meta", sourceSessionId), { signal })
      .then((r) => r.json())
      .then((d: { size?: number; error?: string }) => {
        if (signal.aborted) return;
        setError(d.error ?? (!isPdf && typeof d.size === "number" && d.size > DOCX_PREVIEW_MAX_BYTES
          ? "DOCX too large for preview (>10MB)" : null));
        if (typeof d.size === "number") setSize(d.size);
      })
      .catch((e) => { if (!signal.aborted) setError(String(e)); });
  }, [filePath, isPdf, sourceSessionId]);

  useEffect(() => {
    setBust(0);
    setSize(null);
    setError(null);
    revisionRef.current = null;
    hasSubscribedRef.current = false;
    const controller = new AbortController();
    refreshMetadata(controller.signal);
    return () => controller.abort();
  }, [refreshMetadata]);

  useEffect(() => {
    setWatching(false);
    if (!active) return;

    const es = createEventStream(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    // A prior subscription may have closed before establishing its revision.
    const reconnect = hasSubscribedRef.current;
    hasSubscribedRef.current = true;
    const updateRevision = (e: Event) => {
      const revision = JSON.parse((e as MessageEvent).data) as MediaRevision;
      const previous = revisionRef.current;
      revisionRef.current = revision;
      if (previous?.mtime === revision.mtime && previous.size === revision.size) return;
      setSize(revision.size);
      if (!previous && !reconnect) return;
      if (!isPdf && revision.size > DOCX_PREVIEW_MAX_BYTES) {
        setError("DOCX too large for preview (>10MB)");
        return;
      }
      setError(null);
      setBust((b) => b + 1);
    };
    es.addEventListener("connected", (e) => {
      updateRevision(e);
      setWatching(true);
    });
    es.addEventListener("change", updateRevision);
    es.addEventListener("error", () => setWatching(false));
    es.onerror = () => setWatching(false);

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [active, filePath, isPdf, sourceSessionId]);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <FileViewerToolbar filePath={filePath} cwd={cwd} explorerToggle={explorerToggle}>
        <span className="file-viewer-meta">{ext === "docx" ? "docx preview" : "pdf"}</span>
        <button className="file-viewer-icon-button" title={t("i18n.refresh")} aria-label={t("i18n.refresh")}
          onClick={() => { setError(null); resource.refresh(); }}>↻</button>
        {size != null && <span>{formatSize(size)}</span>}
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
        <span
          title={watching ? t("i18n.liveSync") : t("i18n.notWatching")}
          style={{ display: "flex", alignItems: "center", gap: 4, color: watching ? "#4ade80" : "var(--text-dim)", flexShrink: 0 }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: watching ? "#4ade80" : "var(--border)",
              display: "inline-block",
              boxShadow: watching ? "0 0 4px #4ade80" : "none",
            }}
          />
          {watching ? "live" : "static"}
        </span>
      </FileViewerToolbar>
      <div style={{ flex: 1, minHeight: 0, background: "var(--bg-panel)" }}>
        {resourceError ? (
          <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, color: "#f87171", fontSize: 13, textAlign: "center" }}>
            {resourceError}
          </div>
        ) : previewUrl ? (
          <iframe
            key={previewUrl}
            src={previewUrl}
            referrerPolicy="no-referrer"
            sandbox={isPdf ? undefined : ""}
            title={t("i18n.previewFile", { file: getFileName(filePath) })}
            style={{ width: "100%", height: "100%", border: "none", background: isPdf ? "var(--bg)" : "#eef1f5" }}
          />
        ) : null}
      </div>
    </div>
  );
}

export function FileViewer({ filePath, active = true, cwd, sourceSessionId, explorerToggle, ...textProps }: Props) {
  if (isImagePath(filePath)) {
    return <ImageViewer filePath={filePath} active={active} cwd={cwd} sourceSessionId={sourceSessionId} explorerToggle={explorerToggle} />;
  }
  if (isAudioPath(filePath)) {
    return <AudioViewer filePath={filePath} active={active} cwd={cwd} sourceSessionId={sourceSessionId} explorerToggle={explorerToggle} />;
  }
  if (isDocumentPreviewPath(filePath)) {
    return <DocumentViewer filePath={filePath} active={active} cwd={cwd} sourceSessionId={sourceSessionId} explorerToggle={explorerToggle} />;
  }
  return <TextFileViewer key={filePath} filePath={filePath} active={active} cwd={cwd} sourceSessionId={sourceSessionId} explorerToggle={explorerToggle} {...textProps} />;
}

function TextFileViewer({ filePath, active = true, cwd, sourceSessionId, onOpenFile, onMentionLines, gitRefreshKey, initialDisplayMode, diffRequest, explorerToggle, fileDrafts }: Props) {
  const { isDark } = useTheme();
  const { t } = useI18n();
  const draft = useFileDraft(fileDrafts, filePath);
  const language = draft?.language ?? "text";
  const [markdownUnsafe, setMarkdownUnsafe] = useState<string | null>(null);
  const [plainHighlight, setPlainHighlight] = useState(false);
  const contentRequestRef = useRef(0);
  const lastReadTextRef = useRef<string | null>(null);
  const refreshOnActivateRef = useRef(false);
  const [gitDiff, setGitDiff] = useState<GitFileDiffResponse | null>(null);
  const [gitDiffLoading, setGitDiffLoading] = useState(initialDisplayMode === "diff");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [displayMode, setDisplayMode] = useState<DisplayMode>("source");
  const [wrapLines, setWrapLines] = useState(false);
  const [watching, setWatching] = useState(false);
  const esRef = useRef<EventStreamLike | null>(null);
  const gitDiffRequestRef = useRef(0);
  const gitRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [selectedLineRange, setSelectedLineRange] = useState<SelectedLineRange | null>(null);

  const fetchContent = useCallback(async (targetPath: string) => {
    const request = ++contentRequestRef.current;
    try {
      const next = await fileDrafts.refresh(targetPath, sourceSessionId);
      if (request !== contentRequestRef.current || !next) return null;
      setError(null);
      if (lastReadTextRef.current !== next.content) setMarkdownUnsafe(null);
      lastReadTextRef.current = next.content;
      return next;
    } catch (error) {
      if (request === contentRequestRef.current) setError(String(error));
      return null;
    }
  }, [fileDrafts, sourceSessionId]);

  const fetchGitDiff = useCallback(async (targetPath: string) => {
    const requestId = ++gitDiffRequestRef.current;
    setGitDiffLoading(true);
    if (!cwd) {
      setGitDiff(null);
      setGitDiffLoading(false);
      return;
    }

    try {
      const params = new URLSearchParams({ cwd, path: targetPath });
      const response = await apiFetch(apiUrl(`/git/diff?${params.toString()}`));
      const next = await response.json() as GitFileDiffResponse & { error?: string };
      if (requestId !== gitDiffRequestRef.current) return;
      setGitDiff(response.ok && next.supported && typeof next.patch === "string" ? next : null);
    } catch {
      if (requestId === gitDiffRequestRef.current) setGitDiff(null);
    } finally {
      if (requestId === gitDiffRequestRef.current) setGitDiffLoading(false);
    }
  }, [cwd]);

  const scheduleGitDiff = useCallback((targetPath: string) => {
    clearTimeout(gitRefreshTimerRef.current);
    gitRefreshTimerRef.current = setTimeout(() => void fetchGitDiff(targetPath), 100);
  }, [fetchGitDiff]);

  const hasGitDiff = gitDiff?.supported === true && typeof gitDiff.patch === "string";
  const isDeletedDiff = hasGitDiff && gitDiff.status === "deleted";

  // 仅文件或读取上下文变化重置视图；切换标签不影响编辑器和滚动位置。
  useEffect(() => {
    setLoading(true);
    setError(null);
    setGitDiff(null);
    setDisplayMode("source");
    setWrapLines(false);
    setMarkdownUnsafe(null);
    setSelectedLineRange(null);
    refreshOnActivateRef.current = false;

    let cancelled = false;
    const requests = contentRequestRef;
    void fetchContent(filePath).finally(() => { if (!cancelled) setLoading(false); });
    return () => {
      cancelled = true;
      ++requests.current;
    };
  }, [filePath, fetchContent, cwd]);

  useEffect(() => {
    setWatching(false);
    if (!active) {
      refreshOnActivateRef.current = true;
      return;
    }
    if (refreshOnActivateRef.current) {
      refreshOnActivateRef.current = false;
      void fetchContent(filePath);
      scheduleGitDiff(filePath);
    }
    if (isDeletedDiff) return;

    const es = createEventStream(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    let lastRevision: MediaRevision | null = null;
    let disconnected = false;
    const refresh = () => {
      void fetchContent(filePath);
      if (fileDrafts.get(filePath)?.status === "saved") scheduleGitDiff(filePath);
    };

    es.addEventListener("connected", (e) => {
      setWatching(true);
      const revision = JSON.parse((e as MessageEvent).data) as MediaRevision;
      const changed = lastRevision
        ? lastRevision.mtime !== revision.mtime || lastRevision.size !== revision.size
        : disconnected;
      lastRevision = revision;
      if (changed) refresh();
    });

    es.addEventListener("change", (e) => {
      lastRevision = JSON.parse((e as MessageEvent).data) as MediaRevision;
      refresh();
    });

    es.onerror = () => {
      disconnected = true;
      setWatching(false);
    };

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [active, isDeletedDiff, filePath, fetchContent, scheduleGitDiff, sourceSessionId, fileDrafts]);

  useEffect(() => {
    scheduleGitDiff(filePath);
    return () => clearTimeout(gitRefreshTimerRef.current);
  }, [scheduleGitDiff, filePath, gitRefreshKey]);

  // 读取上下文变化会重置视图；缓存语言未变时也要恢复 Markdown 默认模式。
  useEffect(() => {
    if (language === "markdown" && initialDisplayMode !== "diff") {
      setDisplayMode("preview");
    }
  }, [language, initialDisplayMode, cwd, sourceSessionId]);

  useEffect(() => {
    if (!hasGitDiff && displayMode === "diff") setDisplayMode("source");
  }, [displayMode, hasGitDiff]);

  // Opened from the Changes list (initialDisplayMode === "diff"): switch to the
  // diff view once the git diff has resolved. We do this after the diff loads
  // rather than at mount so files without a diff never flash an empty diff view.
  const autoDiffAppliedRef = useRef(false);
  useEffect(() => {
    autoDiffAppliedRef.current = false;
  }, [filePath, diffRequest]);
  useEffect(() => {
    if (initialDisplayMode === "diff" && hasGitDiff && !autoDiffAppliedRef.current) {
      autoDiffAppliedRef.current = true;
      setDisplayMode("diff");
    }
  }, [initialDisplayMode, hasGitDiff, diffRequest]);

  const content = draft?.text ?? "";
  const fallbackReason = useMemo(() => displayMode === "preview" && language === "markdown"
    ? markdownUnsafe ?? markdownFallbackReason(content, filePath) : null,
    [displayMode, language, markdownUnsafe, content, filePath]);

  useEffect(() => {
    const updateSelectedLineRange = () => {
      const root = contentRef.current;
      setSelectedLineRange(
        onMentionLines && displayMode === "source" && root
          ? getSelectedSourceLineRange(root, window.getSelection())
          : null,
      );
    };

    if (draft?.editable) return;
    updateSelectedLineRange();
    if (!onMentionLines || displayMode !== "source") return;

    document.addEventListener("selectionchange", updateSelectedLineRange);
    return () => document.removeEventListener("selectionchange", updateSelectedLineRange);
  }, [content, displayMode, onMentionLines, draft?.editable]);

  const mentionLineRange = useCallback((lineRange: SelectedLineRange | null) => {
    if (!onMentionLines || !lineRange) return;
    onMentionLines(
      getRelativeFilePath(filePath, cwd),
      lineRange.startLine,
      lineRange.endLine,
    );
  }, [cwd, filePath, onMentionLines]);

  const handleMentionSelectedLines = useCallback(() => {
    mentionLineRange(selectedLineRange);
  }, [mentionLineRange, selectedLineRange]);

  useEffect(() => {
    if (!onMentionLines || displayMode !== "source") return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.key.toLowerCase() !== "i" || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey) return;

      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, [contenteditable='true']")) return;

      const root = contentRef.current;
      const lineRange = root ? getSelectedSourceLineRange(root, window.getSelection()) : null;
      if (!lineRange) return;

      event.preventDefault();
      mentionLineRange(lineRange);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [displayMode, mentionLineRange, onMentionLines]);

  const isLoading = loading || (initialDisplayMode === "diff" && gitDiffLoading && !autoDiffAppliedRef.current);
  const loadError = !isDeletedDiff && !draft?.editable ? error : null;
  if (isLoading || loadError || (draft?.size == null && !isDeletedDiff)) {
    return (
      <div className="file-viewer-shell">
        <FileViewerToolbar filePath={filePath} cwd={cwd} explorerToggle={explorerToggle} />
        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: !isLoading && loadError ? "#f87171" : "var(--text-muted)", fontSize: 13 }}>
          {isLoading ? t("i18n.loading") : loadError}
        </div>
      </div>
    );
  }

  const isHtml = language === "html";
  const isMarkdown = language === "markdown";
  const hasPreview = isHtml || isMarkdown;
  const markdownDirectory = getFileDirectory(filePath);
  const lines = content.split(/\r\n|\r|\n/);
  const useLightweightSource = lines.length > SOURCE_HIGHLIGHT_MAX_LINES;
  const effectiveDisplayMode = isDeletedDiff || (initialDisplayMode === "diff" && hasGitDiff && !autoDiffAppliedRef.current) ? "diff" : displayMode;
  const displayModes: DisplayMode[] = isDeletedDiff
    ? ["diff"]
    : [
        "source",
        ...(hasPreview ? ["preview" as const] : []),
        ...(hasGitDiff ? ["diff" as const] : []),
      ];
  const fileNotice = isDeletedDiff
    ? t("files.deleted")
    : effectiveDisplayMode === "source" && plainHighlight ? t("files.plainHighlight") : null;

  return (
    <div className="file-viewer-shell"
      onKeyDownCapture={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
          event.preventDefault(); event.stopPropagation(); void fileDrafts.flush(filePath);
        }
      }}>
      <FileViewerToolbar filePath={filePath} cwd={cwd} explorerToggle={explorerToggle}>
        {fileNotice && <span className="file-viewer-meta" title={fileNotice}>{fileNotice}</span>}
        {!isDeletedDiff && (
          <div className="file-viewer-status">
            <span className={`file-save-status ${draft?.status ?? "saved"}`} role="status" title={draft?.error ?? error ?? undefined}>
              {draft?.editable ? t(`files.${draft.status}`) : t("files.readOnly")}
              {(draft?.error || error) && draft?.status !== "failed" && <span aria-label={draft?.error ?? error ?? undefined}> ⚠</span>}
              {draft?.status === "failed" && <button onClick={() => void fileDrafts.flush(filePath)}>{t("files.retry")}</button>}
            </span>
            <span
              title={watching ? t("i18n.liveSync") : t("i18n.notWatching")}
              aria-label={watching ? t("i18n.liveSync") : t("i18n.notWatching")}
              className="file-viewer-live-indicator"
              style={{
                background: watching ? "#4ade80" : "var(--border)",
                boxShadow: watching ? "0 0 4px #4ade80" : "none",
              }}
            />
          </div>
        )}

        <div className="file-viewer-controls">
          {displayModes.length > 1 && (
            <div className="file-viewer-mode-switch" aria-label={t("i18n.fileViewMode")}>
              {displayModes.map((mode) => {
                const active = effectiveDisplayMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => { void fileDrafts.flush(filePath); setDisplayMode(mode); }}
                    title={mode === "diff" ? t("i18n.compareHead") : undefined}
                    aria-pressed={active}
                    className="file-viewer-mode-button"
                    style={{
                      background: active ? "var(--bg-selected)" : "transparent",
                      color: active ? "var(--text)" : "var(--text-muted)",
                    }}
                  >
                    {DISPLAY_MODE_LABELS[mode]}
                  </button>
                );
              })}
            </div>
          )}

          <div className="file-viewer-actions">
            {effectiveDisplayMode === "source" && (
              <>
                <button
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={handleMentionSelectedLines}
                  title={t("i18n.mentionSelectedLines")}
                  aria-label={t("i18n.mentionSelectedLines")}
                  disabled={!selectedLineRange}
                  className="file-viewer-icon-button"
                >
                  <MentionIcon />
                </button>
                <button
                  type="button"
                  onClick={() => setWrapLines((value) => !value)}
                  title={wrapLines ? t("i18n.disableWrap") : t("i18n.enableWrap")}
                  aria-label={wrapLines ? t("i18n.disableWrap") : t("i18n.enableWrap")}
                  aria-pressed={wrapLines}
                  className="file-viewer-icon-button"
                  style={{
                    background: wrapLines ? "var(--bg-selected)" : "transparent",
                    color: wrapLines ? "var(--text)" : "var(--text-muted)",
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 6h18" />
                    <path d="M3 12h15a3 3 0 1 1 0 6h-4" />
                    <path d="m16 16-2 2 2 2" />
                    <path d="M3 18h7" />
                  </svg>
                </button>
              </>
            )}
          </div>

          {!isDeletedDiff && <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />}
        </div>
      </FileViewerToolbar>

      {/* Content area */}
      <div ref={contentRef} className="file-viewer-content" style={{ flex: 1, overflow: "auto", background: "var(--bg)" }}>
        {effectiveDisplayMode === "diff" && hasGitDiff ? (
          <DiffView patch={gitDiff.patch!} />
        ) : isHtml && effectiveDisplayMode === "preview" ? (
          <iframe
            srcDoc={content}
            sandbox="allow-scripts"
            style={{ width: "100%", height: "100%", border: "none", background: "var(--bg)" }}
             title={t("i18n.htmlPreview")}
          />
        ) : isMarkdown && effectiveDisplayMode === "preview" && draft?.editable && !fallbackReason ? (
          <MarkdownEditor filePath={filePath} value={content} cwd={cwd} sourceSessionId={sourceSessionId} dark={isDark}
            onChange={(value) => fileDrafts.edit(filePath, value)} onFlush={() => void fileDrafts.flush(filePath)}
            onComposition={(active) => fileDrafts.composition(filePath, active)} onOpenFile={onOpenFile} onUnsafe={setMarkdownUnsafe} />
        ) : isMarkdown && effectiveDisplayMode === "preview" ? (
          <div
            className="markdown-body markdown-file-preview"
            style={{ padding: "24px 32px" }}
          >
            {draft?.editable && fallbackReason && <div className="file-markdown-fallback" role="status">{t("files.markdownFallback")} ({fallbackReason})</div>}
            <ReactMarkdown
              remarkPlugins={markdownPreviewRemarkPlugins}
              rehypePlugins={markdownPreviewRehypePlugins}
              urlTransform={markdownUrlTransform}
              components={{
                code({ className, children, ...props }) {
                  const lang = className?.replace("language-", "").toLowerCase() ?? "";
                  const raw = String(children);
                  const isBlock = className?.includes("language-") || raw.includes("\n");
                  if (isBlock) {
                    if (lang === "mermaid") {
                      return <MermaidBlock code={raw.replace(/\n$/, "")} defaultPreview />;
                    }
                    return <CodeBlock code={raw.replace(/\n$/, "")} lang={lang} />;
                  }
                  return (
                    <code className={className} {...props}>
                      {children}
                    </code>
                  );
                },
                pre({ children }) {
                  // Render the code block directly — CodeBlock provides its own wrapping.
                  // For non-mermaid blocks, pass through to default pre rendering.
                  return <>{children}</>;
                },
                a({ href, children, ...props }) {
                  delete props.node;
                  const linkedFile = onOpenFile
                    ? resolveLocalFileHref(href, markdownDirectory, cwd ?? markdownDirectory)
                    : null;
                  if (!linkedFile || !onOpenFile) {
                    return <a href={href} {...props}>{children}</a>;
                  }

                  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
                    if (event.defaultPrevented || event.button !== 0) return;
                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    onOpenFile(linkedFile);
                  };

                  return <a href={href} {...props} onClick={handleClick}>{children}</a>;
                },
                img({ src, alt, ...props }) {
                  delete props.node;
                  const imagePath = typeof src === "string"
                    ? resolveLocalFileHref(src, markdownDirectory, cwd ?? markdownDirectory)
                    : null;
                  if (imagePath) return <ResourceImage filePath={imagePath} sessionId={sourceSessionId} alt={alt ?? ""} loading="lazy" {...props} />;
                  // 外部图片不携带 Service 凭据。
                  // eslint-disable-next-line @next/next/no-img-element
                  return <img src={src} alt={alt ?? ""} loading="lazy" {...props} />;
                },
              }}
            >
              {content}
            </ReactMarkdown>
          </div>
        ) : draft?.editable ? (
          <Suspense fallback={<div role="status" style={{ padding: 16, color: "var(--text-muted)" }}>{t("i18n.loading")}</div>}>
            <SourceEditor filePath={filePath} value={content} language={language} dark={isDark} wrap={wrapLines}
              onChange={(value) => { setMarkdownUnsafe(null); fileDrafts.edit(filePath, value); }} onFlush={() => void fileDrafts.flush(filePath)}
              onComposition={(active) => fileDrafts.composition(filePath, active)} onSelection={setSelectedLineRange} onMention={mentionLineRange} onLanguageFallback={setPlainHighlight} />
          </Suspense>
        ) : useLightweightSource ? (
          <div
            className="file-source-view is-lightweight"
            style={{
              width: wrapLines ? "100%" : "max-content",
              minWidth: "100%",
              minHeight: "100%",
              background: "var(--bg)",
              ...FILE_CODE_STYLE,
            }}
          >
            {lines.map((line, lineIndex) => (
              <span
                className="file-source-line"
                data-line-number={lineIndex + 1}
                key={`source-line-${lineIndex}`}
                style={{ display: "flex", minWidth: "100%" }}
              >
                <span aria-hidden="true" style={FILE_LINE_NUMBER_STYLE}>
                  {lineIndex + 1}
                </span>
                <span
                  className="file-source-line-content"
                  style={{
                    flex: "1 1 auto",
                    minWidth: 0,
                    overflowWrap: wrapLines ? "anywhere" : "normal",
                    whiteSpace: wrapLines ? "pre-wrap" : "pre",
                  }}
                >
                  {line}
                </span>
              </span>
            ))}
          </div>
        ) : (
          <SyntaxHighlighter
            className={wrapLines ? "file-source-view is-wrapped" : "file-source-view"}
            language={language === "text" ? "plaintext" : language}
            style={isDark ? vscDarkPlus : vs}
            showLineNumbers
            lineNumberStyle={{
              ...FILE_LINE_NUMBER_STYLE,
            }}
            customStyle={{
              margin: 0,
              padding: 0,
              border: 0,
              background: "var(--bg)",
              ...FILE_CODE_STYLE,
              width: wrapLines ? "100%" : "max-content",
              minWidth: "100%",
              minHeight: "100%",
              overflow: "visible",
            }}
            codeTagProps={{
              style: {
                fontFamily: "var(--font-mono)",
                overflowWrap: wrapLines ? "anywhere" : "normal",
              },
            }}
            renderer={(rendererProps) => (
              <SourceCodeRenderer {...rendererProps} wrapLines={wrapLines} />
            )}
            wrapLongLines={wrapLines}
          >
            {content}
          </SyntaxHighlighter>
        )}
      </div>
    </div>
  );
}
