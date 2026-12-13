"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { apiUrl } from "@/lib/api-base";
import { apiFetch } from "@/lib/api-fetch";
import "./DirectoryPicker.css";

interface Listing {
  path: string;
  parentPath: string | null;
  directories: { name: string; path: string }[];
  drives?: string[];
}

async function browse(path: string, signal: AbortSignal): Promise<Listing> {
  const query = path ? `?path=${encodeURIComponent(path)}` : "";
  const response = await apiFetch(`/cwd/browse${query}`, { signal });
  const data = await response.json() as Listing & { error?: string | { message?: string } };
  if (!response.ok || data.error) {
    const message = typeof data.error === "string" ? data.error : data.error?.message;
    throw new Error(message ?? `HTTP ${response.status}`);
  }
  return data;
}

function breadcrumbs(path: string) {
  // 盘符和 UNC 共享名是根；POSIX 文件名中的反斜杠不是分隔符。
  const root = path.match(/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+\\?|\/)/i)?.[0] ?? "";
  const separator = root === "/" ? "/" : "\\";
  let prefix = root;
  const parts = path.slice(root.length).split(separator).filter(Boolean).map((name) => {
    prefix += name;
    const part = { name, path: prefix };
    prefix += separator;
    return part;
  });
  return { root, parts };
}

function Chevron() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4" /></svg>;
}

interface Props {
  onCancel: () => void;
  onSelect: (path: string) => void;
  busy?: boolean;
  error?: string | null;
}

export function DirectoryPicker({ onCancel, onSelect, busy = false, error }: Props) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const trail = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const memoryKey = useRef("");
  const backdropDown = useRef(false);
  const [home, setHome] = useState("");
  const [drives, setDrives] = useState<string[]>([]);
  const [current, setCurrent] = useState<Listing>();
  const [request, setRequest] = useState<{ path: string } | null>({ path: "" });
  const [failure, setFailure] = useState<{ message: string; path: string }>();
  const path = current?.path ?? "";
  const { root, parts } = breadcrumbs(path);
  const locked = busy || !!request;

  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    panel.focus();
    return () => panel.close();
  }, []);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function open(target: string) {
      let next = await browse(target, signal);
      if (signal.aborted) return;
      if (!target) {
        setHome(next.path);
        setDrives(next.drives ?? []);
        memoryKey.current = `weclio:directory:${apiUrl("/cwd/browse")}:${next.path}`;
        let saved: string | null = null;
        try { saved = localStorage.getItem(memoryKey.current); } catch { /* 禁用存储时仍可浏览。 */ }
        if (saved && saved !== next.path) {
          try { next = await browse(saved, signal); } catch { /* 旧目录已失效时保留主目录。 */ }
        }
      }
      if (signal.aborted) return;
      setCurrent(next);
      try {
        localStorage.setItem(memoryKey.current, next.path);
      } catch { /* 记忆位置不是浏览的前提。 */ }
    }
    void open(request.path).catch((cause) => {
      if (!signal.aborted) setFailure({ path: request.path, message: cause instanceof Error ? cause.message : String(cause) });
    }).finally(() => {
      if (!signal.aborted) setRequest(null);
    });
    return () => controller.abort();
  }, [request]);

  useLayoutEffect(() => {
    if (trail.current) trail.current.scrollLeft = trail.current.scrollWidth;
    if (list.current) list.current.scrollTop = 0;
  }, [path]);

  function go(target: string) {
    setFailure(undefined);
    setRequest({ path: target });
  }

  return createPortal(
    <dialog ref={dialog} className="directory-picker" role="dialog" aria-label={t("directoryPicker.selectDirectory")}
      onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}
      onMouseDown={(event) => { backdropDown.current = event.button === 0 && event.target === event.currentTarget; }}
      onMouseUp={(event) => {
        if (!busy && backdropDown.current && event.target === event.currentTarget) onCancel();
        backdropDown.current = false;
      }}>
      <div className="directory-picker-body">
        <header>
          <h2>{t("directoryPicker.selectDirectory")}</h2>
          <button type="button" disabled={busy} onClick={onCancel} aria-label={t("i18n.close")}>
            <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" /></svg>
          </button>
        </header>
        <nav aria-label={t("directoryPicker.directoryPath")}>
          <button type="button" className="directory-picker-back" disabled={locked || !current?.parentPath} onClick={() => current?.parentPath && go(current.parentPath)} aria-label={t("directoryPicker.goToParent")} title={t("directoryPicker.goToParent")}>
            <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 16V4m-5 5 5-5 5 5" /></svg>
          </button>
          <div className="directory-picker-location">
            <span>{root === "/" ? "/" : root.replace(/\\$/, "")}</span><Chevron />
            <select aria-label={t("directoryPicker.location")} disabled={locked || !home} value="" onChange={(event) => go(event.target.value)}>
              <option value="" hidden disabled>{root}</option>
              <option value={home}>{t("directoryPicker.home")}</option>
              {[...new Set([...drives, root].filter(Boolean))].map((drive) => <option key={drive} value={drive}>{drive}</option>)}
            </select>
          </div>
          <div className="directory-picker-trail" ref={trail} title={path}>
            {parts.map((part) => (
              <button type="button" key={part.path} title={part.path} aria-current={part.path === path ? "location" : undefined} disabled={locked || (part.path === path && !failure)} onClick={() => go(part.path)}>
                <Chevron /><span>{part.name}</span>
              </button>
            ))}
          </div>
        </nav>
        {(failure || error) && <div className="directory-picker-error" role="alert">{failure?.message ?? error}{failure && <button type="button" onClick={() => go(failure.path)}>{t("files.retry")}</button>}</div>}
        <div className="directory-picker-list" ref={list} aria-busy={!!request}>
          {current?.directories.map((entry) => (
            <button className="directory-picker-entry" type="button" key={entry.path} disabled={locked} title={entry.path} onClick={() => go(entry.path)}>
              <svg width="19" height="19" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
                <path fill="currentColor" fillOpacity=".1" d="M2 6a2 2 0 0 1 2-2h5l2.5 3H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z" />
              </svg>
              <span>{entry.name}</span><Chevron />
            </button>
          ))}
          {current?.directories.length === 0 && <p>{t("directoryPicker.noSubdirectories")}</p>}
        </div>
        <footer>
          {request && <span role="status">{t("directoryPicker.loadingDirectories")}</span>}
          <button type="button" className="directory-picker-action" disabled={busy} onClick={onCancel}>{t("i18n.cancel")}</button>
          <button type="button" className="directory-picker-action" disabled={locked || !path || !!failure} title={path} onClick={() => onSelect(path)}>{busy ? t("i18n.checking") : t("directoryPicker.selectThisFolder")}</button>
        </footer>
      </div>
    </dialog>,
    document.body,
  );
}
