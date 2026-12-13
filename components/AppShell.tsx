"use client";

import { useState, useReducer, useCallback, useRef, useEffect, useLayoutEffect } from "react";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { SessionSidebar } from "./SessionSidebar";
import { ChatWindow } from "./ChatWindow";
import { FileViewer } from "./FileViewer";
import { FileDraftStatus } from "./FileDraftStatus";
import { createFileDraftCoordinator } from "@/hooks/useFileDraft";
import { draftPathKey } from "@/lib/file-draft";
import { clearDraft, composerDraft, moveDraft } from "@/lib/draft-store";
import { FileExplorer, type FileExplorerHandle } from "./FileExplorer";
import { TabBar } from "./TabBar";
import { ArtifactHome } from "./ArtifactHome";
import { ArtifactChanges } from "./ArtifactChanges";
import { artifactTabsReducer, initialArtifactTabs } from "@/lib/artifact-tabs";
import type { TurnChange, TurnFileTarget } from "@/lib/turn-changes";
import { SettingsModal } from "./SettingsModal";
import { CodexUsagePanel } from "./CodexUsagePanel";
import { DesktopUpdateButton } from "./DesktopUpdateButton";
import { useCodexUsage } from "@/hooks/useCodexUsage";
import { ProjectTrustDialog } from "./ProjectTrustDialog";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useAudio } from "@/hooks/useAudio";
import { getFileName, normalizeFilePathSlashes } from "@/lib/file-paths";
import { buildAtMentionText, buildFileAtMentionsText, buildFileLineMentionText } from "@/lib/file-fuzzy";
import { getInitialNavigation } from "@/lib/initial-navigation";
import { bindWindowControlsOverlay } from "@/lib/window-controls-overlay";
import { dismissStartupSplash } from "@/lib/dismiss-startup-splash";
import type { SessionRef } from "@/lib/types";
import type { ProjectTrustStatus } from "@/lib/api-types";
import { PROJECT_FOLDER_CONFIRMED_EVENT } from "@/lib/project-folders";
import type { ChatInputHandle } from "./ChatInput";
import { apiUrl, isApiBaseConfigured } from "@/lib/api-base";
import { apiFetch } from "@/lib/api-fetch";
import { connectLocalWeb } from "@/lib/local-web-connection";

interface SettingsContext {
  cwd: string | null;
  projectName: string | null;
  branch?: string;
}

const TOP_BAR_ICON_BUTTON_SIZE = 36;
const SIDEBAR_DEFAULT_WIDTH = 300;
const SIDEBAR_MIN_WIDTH = 256;
const SIDEBAR_MAX_WIDTH = 480;
const SIDEBAR_COLLAPSE_THRESHOLD = 180;
const SIDEBAR_WIDTH_STORAGE_KEY = "weclio:sidebar-width";
const RIGHT_PANEL_OPEN_STORAGE_KEY = "weclio:right-panel-open";
const TRAJECTORY_STORAGE_KEY = "weclio:show-trajectory";
const RIGHT_PANEL_WIDTH_STORAGE_KEY = "weclio:right-panel-width";
const RIGHT_PANEL_MIN_WIDTH = 320;
const EXPLORER_WIDTH_STORAGE_KEY = "weclio:explorer-width";
const EXPLORER_MIN_WIDTH = 170;
const EXPLORER_COLLAPSED_WIDTH = 33;

function ExplorerIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 5h4l2 2h6a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-1" />
      <path d="M3 8h4l2 2h6a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z" />
    </svg>
  );
}

export function AppShell() {
  const { locale } = useI18n();
  const [configured, setConfigured] = useState(() => isApiBaseConfigured());
  const [connecting, setConnecting] = useState(!configured);
  useEffect(() => {
    if (configured) return;
    const controller = new AbortController();
    void connectLocalWeb(controller.signal).then((connected) => {
      if (controller.signal.aborted) return;
      setConfigured(connected);
      setConnecting(false);
    });
    return () => controller.abort();
  }, [configured]);
  useEffect(() => {
    if (!configured) return dismissStartupSplash();
  }, [configured]);
  if (connecting) return <div role="status" className="flex h-dvh items-center justify-center">{locale === "zh-CN" ? "正在连接 Agent Service…" : "Connecting to Agent Service…"}</div>;
  if (!configured) {
    return <div role="alert" className="flex h-dvh items-center justify-center p-6 text-center">
      {locale === "zh-CN" ? "尚未配置 Agent Service。开发环境请运行 npm run dev:web，或由宿主提供服务连接配置。" : "Agent Service is not configured. Run npm run dev:web for local development, or supply the connection through the host."}
    </div>;
  }
  return <ConfiguredAppShell />;
}

function ConfiguredAppShell() {
  useLayoutEffect(bindWindowControlsOverlay, []);
  const router = useRouter();
  const searchParams = useSearchParams();
  const [initialNavigation] = useState(() => getInitialNavigation(searchParams));
  const { locale, t: translate } = useI18n();
  const isMobile = useIsMobile();
  const { soundEnabled, onSoundToggle, playDoneSound, unlockAudio } = useAudio();
  const [selectedSession, setSelectedSession] = useState<SessionRef | null>(null);
  // A draft id lets the composer exist before a project/cwd has been chosen.
  const [newTaskDraftId, setNewTaskDraftId] = useState<string | null>(null);
  // 切项目会重挂聊天但保留草稿 ID；离开该任务后才丢弃不可再打开的草稿。
  useEffect(() => () => {
    if (newTaskDraftId) clearDraft(`new:${newTaskDraftId}`);
  }, [newTaskDraftId]);
  const [projectCwd, setProjectCwd] = useState<string | null>(null);
  const [draftRuntimeCwd, setDraftRuntimeCwd] = useState<string | null>(null);
  const activeCwd = selectedSession?.cwd ?? draftRuntimeCwd ?? projectCwd;
  const [newTaskShowsProjectPicker, setNewTaskShowsProjectPicker] = useState(false);
  const [initialCwdStatus, setInitialCwdStatus] = useState<"idle" | "validating" | "ready" | "error">(
    () => initialNavigation.requestedCwd ? "validating" : "idle",
  );
  const [initialCwdError, setInitialCwdError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [sessionKey, setSessionKey] = useState(0);
  const sessionKeyRef = useRef<number | null>(null);
  const isCurrentChat = useCallback(() => sessionKeyRef.current === sessionKey, [sessionKey]);
  const remountChat = useCallback(() => {
    // 导航开始即停用旧聊天的异步回调，不等新聊天提交。
    sessionKeyRef.current = null;
    setSessionKey((key) => key + 1);
  }, []);
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0);
  const [fileDrafts] = useState(() => createFileDraftCoordinator(() => setExplorerRefreshKey((key) => key + 1)));
  const [settingsContext, setSettingsContext] = useState<SettingsContext | null>(null);
  const [trajectoryEnabled, setTrajectoryEnabled] = useState(false);
  const [trajectorySessionKey, setTrajectorySessionKey] = useState<number | null>(null);
  const showTrajectory = trajectoryEnabled && trajectorySessionKey === sessionKey;
  const trajectoryTabRef = useRef<HTMLButtonElement>(null);
  const handleShowTrajectory = useCallback(() => {
    setTrajectorySessionKey(sessionKey);
    trajectoryTabRef.current?.focus();
  }, [sessionKey]);
  useEffect(() => {
    setTrajectoryEnabled(window.localStorage.getItem(TRAJECTORY_STORAGE_KEY) === "true");
  }, []);
  function handleTrajectoryEnabledChange(enabled: boolean) {
    setTrajectoryEnabled(enabled);
    if (!enabled) setTrajectorySessionKey(null);
    window.localStorage.setItem(TRAJECTORY_STORAGE_KEY, String(enabled));
  }
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const [sessionReload, setSessionReload] = useState<{ sessionId: string } | null>(null);
  const handlePluginsReloaded = useCallback((sessionId: string) => setSessionReload({ sessionId }), []);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const codexUsage = useCodexUsage(userMenuOpen);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const [projectTrust, setProjectTrust] = useState<ProjectTrustStatus | null>(null);
  const [projectTrustDialogOpen, setProjectTrustDialogOpen] = useState(false);
  const [projectTrustBusy, setProjectTrustBusy] = useState(false);
  const [projectTrustError, setProjectTrustError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_WIDTH);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const lastExpandedSidebarWidthRef = useRef(SIDEBAR_DEFAULT_WIDTH);
  const [mobileSidebarReady, setMobileSidebarReady] = useState(false);
  // On mobile the sidebar is an overlay drawer; hide it by default so the chat
  // is visible on load. Runs once the breakpoint resolves after hydration.
  useEffect(() => {
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  useEffect(() => {
    if (!userMenuOpen) return;
    function closeOnOutsideClick(event: PointerEvent) {
      if (!userMenuRef.current?.contains(event.target as Node)) setUserMenuOpen(false);
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setUserMenuOpen(false);
    }
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [userMenuOpen]);

  useLayoutEffect(() => {
    const storedWidth = Number(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY));
    if (Number.isFinite(storedWidth) && storedWidth >= SIDEBAR_MIN_WIDTH && storedWidth <= SIDEBAR_MAX_WIDTH) {
      setSidebarWidth(storedWidth);
      lastExpandedSidebarWidthRef.current = storedWidth;
      document.documentElement.style.setProperty("--saved-sidebar-width", `${storedWidth}px`);
    }
    const frame = window.requestAnimationFrame(() => setMobileSidebarReady(true));
    return () => window.cancelAnimationFrame(frame);
  }, []);
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const topBarRef = useRef<HTMLDivElement>(null);

  const handleSidebarToggle = useCallback(() => {
    setSidebarOpen((open) => !open);
  }, []);

  const handleSidebarResizeStart = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (isMobile) return;
    event.preventDefault();
    setSidebarResizing(true);
    let pendingWidth = sidebarWidth;

    const move = (pointerEvent: PointerEvent) => {
      pendingWidth = Math.max(0, Math.min(SIDEBAR_MAX_WIDTH, pointerEvent.clientX));
      setSidebarWidth(pendingWidth);
      document.documentElement.style.setProperty("--saved-sidebar-width", `${pendingWidth}px`);
    };
    const stop = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", stop);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setSidebarResizing(false);

      if (pendingWidth < SIDEBAR_COLLAPSE_THRESHOLD) {
        setSidebarOpen(false);
        setSidebarWidth(lastExpandedSidebarWidthRef.current);
        document.documentElement.style.setProperty("--saved-sidebar-width", `${lastExpandedSidebarWidthRef.current}px`);
        return;
      }

      const settledWidth = Math.max(SIDEBAR_MIN_WIDTH, pendingWidth);
      setSidebarWidth(settledWidth);
      lastExpandedSidebarWidthRef.current = settledWidth;
      document.documentElement.style.setProperty("--saved-sidebar-width", `${settledWidth}px`);
      window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(settledWidth));
    };

    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", stop);
  }, [isMobile, sidebarWidth]);

  const handleSidebarResizeReset = useCallback(() => {
    if (isMobile) return;
    setSidebarOpen(true);
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    lastExpandedSidebarWidthRef.current = SIDEBAR_DEFAULT_WIDTH;
    document.documentElement.style.setProperty("--saved-sidebar-width", `${SIDEBAR_DEFAULT_WIDTH}px`);
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(SIDEBAR_DEFAULT_WIDTH));
  }, [isMobile]);

  const [{ tabs: artifactTabs, activeId: activeArtifactId }, dispatchArtifact] = useReducer(artifactTabsReducer, initialArtifactTabs);
  const [turnChanges, setTurnChanges] = useState<{ sessionKey: number; turns: TurnChange[] } | null>(null);
  const handleTurnChangesChange = useCallback((turns: TurnChange[]) => setTurnChanges({ sessionKey, turns }), [sessionKey]);
  const [changesTarget, setChangesTarget] = useState<{ sessionKey: number; turnId: string; path: string; requestId: number } | null>(null);
  const handleChangesTargetHandled = useCallback((requestId: number) => {
    setChangesTarget((target) => target?.requestId === requestId ? null : target);
  }, []);
  const artifactRequestRef = useRef(0);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [rightPanelPreferenceLoaded, setRightPanelPreferenceLoaded] = useState(false);
  const [rightPanelWidth, setRightPanelWidth] = useState(560);
  const [rightPanelResizing, setRightPanelResizing] = useState(false);
  const [rightExplorerCollapsed, setRightExplorerCollapsed] = useState(false);
  const [rightExplorerWidth, setRightExplorerWidth] = useState(230);
  const [rightExplorerResizing, setRightExplorerResizing] = useState(false);
  const lastExpandedExplorerWidthRef = useRef(230);
  const [rightExplorerUploadBusy, setRightExplorerUploadBusy] = useState(false);
  const [rightChangesCount, setRightChangesCount] = useState(0);
  const [rightChangesCollapsed, setRightChangesCollapsed] = useState(true);
  const rightExplorerRef = useRef<FileExplorerHandle>(null);
  const rightWorkspaceRef = useRef<HTMLDivElement>(null);

  // Same @mention format as the chat input's @ autocomplete, so the agent's
  // read tool resolves it the same way (it strips the @ prefix).
  const handleAtMention = useCallback((relativePath: string, isDir: boolean) => {
    chatInputRef.current?.insertText(buildAtMentionText(relativePath, isDir));
  }, []);

  const handleAtMentions = useCallback((relativePaths: string[]) => {
    const mentions = buildFileAtMentionsText(relativePaths);
    if (mentions) chatInputRef.current?.insertText(mentions);
  }, []);

  const handleFileLineMention = useCallback((relativePath: string, startLine: number, endLine: number) => {
    chatInputRef.current?.insertText(buildFileLineMentionText(relativePath, startLine, endLine));
  }, []);

  const initialSessionId = initialNavigation.sessionId;

  useLayoutEffect(() => {
    const stored = window.localStorage.getItem(RIGHT_PANEL_OPEN_STORAGE_KEY);
    if (stored !== null) setRightPanelOpen(stored === "true");

    const maxPanelWidth = Math.max(RIGHT_PANEL_MIN_WIDTH, window.innerWidth - SIDEBAR_DEFAULT_WIDTH - 360);
    const storedPanelValue = window.localStorage.getItem(RIGHT_PANEL_WIDTH_STORAGE_KEY);
    const storedPanelWidth = Number(storedPanelValue);
    const panelWidth = storedPanelValue !== null && Number.isFinite(storedPanelWidth)
      ? Math.min(maxPanelWidth, Math.max(RIGHT_PANEL_MIN_WIDTH, storedPanelWidth))
      : Math.min(maxPanelWidth, 560);
    setRightPanelWidth(panelWidth);
    document.documentElement.style.setProperty("--saved-right-panel-width", `${panelWidth}px`);

    const maxExplorerWidth = Math.max(EXPLORER_MIN_WIDTH, panelWidth - 220);
    const storedExplorerValue = window.localStorage.getItem(EXPLORER_WIDTH_STORAGE_KEY);
    const storedExplorerWidth = Number(storedExplorerValue);
    const explorerWidth = storedExplorerValue !== null && Number.isFinite(storedExplorerWidth)
      ? Math.min(maxExplorerWidth, Math.max(EXPLORER_MIN_WIDTH, storedExplorerWidth))
      : Math.min(maxExplorerWidth, 230);
    setRightExplorerWidth(explorerWidth);
    lastExpandedExplorerWidthRef.current = explorerWidth;
    document.documentElement.style.setProperty("--saved-explorer-width", `${explorerWidth}px`);
    setRightPanelPreferenceLoaded(true);
  }, []);

  useEffect(() => {
    if (!rightPanelPreferenceLoaded) return;
    window.localStorage.setItem(RIGHT_PANEL_OPEN_STORAGE_KEY, String(rightPanelOpen));
  }, [rightPanelOpen, rightPanelPreferenceLoaded]);
  const [initialSidebarLoaded, setInitialSidebarLoaded] = useState(false);
  const [readySessionId, setReadySessionId] = useState<string | null>(null);
  const handleInitialSidebarLoaded = useCallback(() => setInitialSidebarLoaded(true), []);
  const handleInitialContentReady = useCallback((id: string) => setReadySessionId(id), []);
  useEffect(() => {
    const requestedCwd = initialNavigation.requestedCwd;
    if (!requestedCwd || sessionKey !== 0) return;

    const controller = new AbortController();
    setInitialCwdStatus("validating");
    setInitialCwdError(null);

    void apiFetch(apiUrl("/cwd/validate"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: requestedCwd }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json().catch(() => ({})) as { cwd?: string; error?: string };
        if (!response.ok || !data.cwd) {
          throw new Error(data.error ?? `HTTP ${response.status}`);
        }

        if (controller.signal.aborted) return;
        setProjectCwd(data.cwd);
        setNewTaskDraftId("initial-project");
        setInitialCwdStatus("ready");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setInitialCwdError(error instanceof Error ? error.message : String(error));
        setInitialCwdStatus("error");
      });

    return () => controller.abort();
  }, [initialNavigation, sessionKey]);

  const handleProjectChange = useCallback((cwd: string | null) => {
    if (cwd === projectCwd && activeCwd === cwd) return;
    if (cwd && cwd === activeCwd && !selectedSession) {
      setProjectCwd(cwd);
      return;
    }
    if (activeCwd !== cwd) dispatchArtifact({ type: "reset" });
    setSelectedSession(null);
    setProjectCwd(cwd);
    setDraftRuntimeCwd(null);
    if (cwd) setNewTaskDraftId((id) => id ?? `project-${sessionKey + 1}`);
    remountChat();
    router.replace("/");
  }, [activeCwd, projectCwd, remountChat, router, selectedSession, sessionKey]);

  const handleSelectSession = useCallback((session: SessionRef, isRestore = false) => {
    if (activeCwd !== session.cwd) dispatchArtifact({ type: "reset" });
    setNewTaskDraftId(null);
    setNewTaskShowsProjectPicker(false);
    setProjectCwd(session.cwd);
    setDraftRuntimeCwd(null);
    setSelectedSession(session);
    remountChat();
    if (isMobile && !isRestore) setSidebarOpen(false);
    // 地址已经正确时不替换，以免重新挂载页面。
    if (!isRestore) {
      router.replace(`?session=${encodeURIComponent(session.id)}`);
    }
  }, [activeCwd, router, isMobile, remountChat]);

  const handleNewSession = useCallback((draftId: string, cwd: string | null) => {
    if (activeCwd !== cwd) dispatchArtifact({ type: "reset" });
    setProjectCwd(cwd);
    setDraftRuntimeCwd(null);
    setSelectedSession(null);
    setNewTaskDraftId(draftId);
    // Always show the picker on new-task drafts: pre-filled with the current
    // project (if any), switchable, or send to fall back to the default workspace.
    setNewTaskShowsProjectPicker(true);
    remountChat();
    if (isMobile) setSidebarOpen(false);
    router.replace("/");
  }, [activeCwd, router, isMobile, remountChat]);

  // Global keyboard shortcuts (handles Esc, Ctrl+Alt+N etc.)
  useGlobalKeyboardShortcuts({
    onNewSession: (cwd) => handleNewSession(`kb-${Date.now()}`, cwd),
    activeCwd: projectCwd,
  });

  // 草稿首次落盘后才更新 URL；继续复用当前聊天实例。
  const handleSessionCreated = useCallback((session: SessionRef) => {
    if (!isCurrentChat()) return;
    if (newTaskDraftId) moveDraft(`new:${newTaskDraftId}`, session.id);
    setNewTaskDraftId(null);
    setNewTaskShowsProjectPicker(false);
    setDraftRuntimeCwd(null);
    setSelectedSession(session);
    setRefreshKey((k) => k + 1);
    router.replace(`?session=${encodeURIComponent(session.id)}`);
  }, [isCurrentChat, newTaskDraftId, router]);

  const handleAgentEnd = useCallback(() => {
    if (!isCurrentChat()) return;
    setRefreshKey((k) => k + 1);
    setExplorerRefreshKey((k) => k + 1);
  }, [isCurrentChat]);

  const handleSessionForked = useCallback((newSessionId: string) => {
    if (!isCurrentChat() || !selectedSession) return;
    setRefreshKey((k) => k + 1);
    remountChat();
    setNewTaskDraftId(null);
    setNewTaskShowsProjectPicker(false);
    setSelectedSession({ id: newSessionId, cwd: selectedSession.cwd });
    router.replace(`?session=${encodeURIComponent(newSessionId)}`);
  }, [isCurrentChat, router, selectedSession, remountChat]);

  const handleSessionDeleted = useCallback((sessionId: string) => {
    setRefreshKey((k) => k + 1);
    if (selectedSession?.id === sessionId) {
      setSelectedSession(null);
      setNewTaskDraftId(`project-${sessionKey + 1}`);
      setProjectCwd(selectedSession.cwd);
      remountChat();
      router.replace("/");
    }
  }, [selectedSession, router, remountChat, sessionKey]);

  const handleOpenFile = useCallback((
    filePath: string,
    fileName: string,
    options?: { sourceSessionId?: string | null; modeHint?: "diff" },
  ) => {
    const path = normalizeFilePathSlashes(filePath);
    dispatchArtifact({
      type: "open",
      tab: {
        id: `file:${draftPathKey(path)}`, kind: "file", label: fileName, filePath: path,
        ...(options?.sourceSessionId ? { sourceSessionId: options.sourceSessionId } : {}),
        ...(options?.modeHint ? { initialDisplayMode: options.modeHint, diffRequest: ++artifactRequestRef.current } : {}),
      },
    });
    setRightPanelOpen(true);
    // On mobile the file panel is full-screen; close the drawer so it shows.
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  const handleOpenLinkedFile = useCallback((filePath: string, sourceSessionId?: string) => {
    handleOpenFile(filePath, getFileName(filePath), { sourceSessionId: sourceSessionId ?? selectedSession?.id ?? null });
  }, [handleOpenFile, selectedSession?.id]);

  const handleOpenArtifact = useCallback((kind: "home" | "files" | "changes") => {
    if (kind === "home") dispatchArtifact({ type: "open", tab: { id: "home", kind } });
    else if (kind === "files") dispatchArtifact({ type: "open", tab: { id: "files", kind } });
    else dispatchArtifact({ type: "open", tab: { id: "changes", kind } });
    setRightPanelOpen(true);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  const handleOpenChanges = useCallback((target: TurnFileTarget) => {
    setChangesTarget({ sessionKey, ...target, requestId: ++artifactRequestRef.current });
    handleOpenArtifact("changes");
  }, [handleOpenArtifact, sessionKey]);

  const handleRightPanelResizeStart = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    setRightPanelResizing(true);
    let pendingWidth = rightPanelWidth;
    const move = (pointerEvent: PointerEvent) => {
      const occupiedSidebarWidth = sidebarOpen && window.innerWidth > 640 ? sidebarWidth : 0;
      const maxWidth = Math.max(RIGHT_PANEL_MIN_WIDTH, window.innerWidth - occupiedSidebarWidth - 360);
      pendingWidth = Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(maxWidth, window.innerWidth - pointerEvent.clientX));
      setRightPanelWidth(pendingWidth);
      document.documentElement.style.setProperty("--saved-right-panel-width", `${pendingWidth}px`);
    };
    const stop = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", stop);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setRightPanelResizing(false);
      window.localStorage.setItem(RIGHT_PANEL_WIDTH_STORAGE_KEY, String(pendingWidth));
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", stop);
  }, [rightPanelWidth, sidebarOpen, sidebarWidth]);

  const handleExplorerResizeStart = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const workspace = rightWorkspaceRef.current;
    if (!workspace) return;
    event.preventDefault();
    setRightExplorerResizing(true);
    const bounds = workspace.getBoundingClientRect();
    let pendingWidth = rightExplorerWidth;
    const move = (pointerEvent: PointerEvent) => {
      const available = Math.max(360, bounds.width);
      pendingWidth = Math.max(EXPLORER_COLLAPSED_WIDTH, Math.min(available - 220, bounds.right - pointerEvent.clientX));
      setRightExplorerWidth(pendingWidth);
      document.documentElement.style.setProperty("--saved-explorer-width", `${pendingWidth}px`);
    };
    const stop = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", stop);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setRightExplorerResizing(false);

      if (pendingWidth < EXPLORER_MIN_WIDTH) {
        setRightExplorerCollapsed(true);
        setRightExplorerWidth(lastExpandedExplorerWidthRef.current);
        document.documentElement.style.setProperty("--saved-explorer-width", `${lastExpandedExplorerWidthRef.current}px`);
        return;
      }

      lastExpandedExplorerWidthRef.current = pendingWidth;
      window.localStorage.setItem(EXPLORER_WIDTH_STORAGE_KEY, String(pendingWidth));
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", stop);
  }, [rightExplorerWidth]);

  const handleDraftWorkspace = useCallback((cwd: string | null) => {
    if (isCurrentChat()) setDraftRuntimeCwd(cwd);
  }, [isCurrentChat]);

  const draftKey = selectedSession?.id ?? (newTaskDraftId ? `new:${newTaskDraftId}` : null);
  useLayoutEffect(() => {
    sessionKeyRef.current = draftKey ? sessionKey : null;
    return () => { sessionKeyRef.current = null; };
  }, [sessionKey, draftKey]);
  const startupCwdStatus = sessionKey === 0 ? initialCwdStatus : "idle";
  const startupReady = initialSidebarLoaded
    && startupCwdStatus !== "validating"
    && (!selectedSession || readySessionId === selectedSession.id);

  useEffect(() => {
    if (startupReady) return dismissStartupSplash();
  }, [startupReady]);

  const projectTrustScopeRef = useRef<{ cwd: string } | null>(null);
  useLayoutEffect(() => {
    projectTrustScopeRef.current = activeCwd ? { cwd: activeCwd } : null;
    return () => { projectTrustScopeRef.current = null; };
  }, [activeCwd]);

  useEffect(() => {
    setProjectTrust(null);
    setProjectTrustDialogOpen(false);
    setProjectTrustError(null);
    setProjectTrustBusy(false);
    const scope = projectTrustScopeRef.current;
    if (!scope || scope.cwd !== activeCwd) return;

    let request: AbortController | undefined;
    const loadProjectTrust = () => {
      if (projectTrustScopeRef.current !== scope) return;
      request?.abort();
      const controller = new AbortController();
      request = controller;
      apiFetch(apiUrl(`/project-trust?cwd=${encodeURIComponent(scope.cwd)}`), {
        signal: controller.signal,
      })
        .then(async (response) => {
          const data = await response.json() as ProjectTrustStatus & { error?: string };
          if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
          if (projectTrustScopeRef.current === scope && !controller.signal.aborted) setProjectTrust(data);
        })
        .catch((error) => {
          if (projectTrustScopeRef.current === scope && !controller.signal.aborted) console.error("Failed to load project trust:", error);
        });
    };
    const handleFolderConfirmed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === scope.cwd) loadProjectTrust();
    };
    loadProjectTrust();
    window.addEventListener(PROJECT_FOLDER_CONFIRMED_EVENT, handleFolderConfirmed);
    return () => {
      window.removeEventListener(PROJECT_FOLDER_CONFIRMED_EVENT, handleFolderConfirmed);
      request?.abort();
    };
  }, [activeCwd]);

  const handleTrustProject = useCallback(async () => {
    const scope = projectTrustScopeRef.current;
    if (!scope || scope.cwd !== activeCwd || projectTrustBusy) return;
    setProjectTrustBusy(true);
    setProjectTrustError(null);
    try {
      const response = await apiFetch(apiUrl("/project-trust"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: scope.cwd }),
      });
      const data = await response.json() as ProjectTrustStatus & { error?: string };
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      if (projectTrustScopeRef.current !== scope) return;
      setProjectTrust(data);
      setProjectTrustDialogOpen(false);
      setModelsRefreshKey((key) => key + 1);
      remountChat();
    } catch (error) {
      if (projectTrustScopeRef.current === scope) {
        setProjectTrustError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (projectTrustScopeRef.current === scope) setProjectTrustBusy(false);
    }
  }, [activeCwd, projectTrustBusy, remountChat]);

  const activeArtifact = artifactTabs.find((tab) => tab.id === activeArtifactId);
  const activeFileTab = activeArtifact?.kind === "file" ? activeArtifact : null;
  const showExplorer = activeArtifact?.kind === "files" || activeArtifact?.kind === "file";
  const explorerIsCollapsed = activeArtifact?.kind === "file" && rightExplorerCollapsed;
  function openSettings() {
    setUserMenuOpen(false);
    setSettingsContext({
      cwd: activeCwd,
      projectName: activeCwd ? getFileName(activeCwd) || activeCwd : null,
    });
    if (isMobile) setSidebarOpen(false);
  }
  const windowTitle = "weclio";

  useEffect(() => {
    const syncWindowTitle = () => {
      if (document.title !== windowTitle) document.title = windowTitle;
    };

    syncWindowTitle();
    const observer = new MutationObserver(syncWindowTitle);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [windowTitle]);

  const sidebarContent = (
    <>
      <SessionSidebar
        selectedSessionId={selectedSession?.id ?? null}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        initialSessionId={initialSessionId}
        skipInitialProjectSelection={initialNavigation.requestedCwd !== null || sessionKey !== 0}
        onInitialLoadDone={handleInitialSidebarLoaded}
        refreshKey={refreshKey}
        onSessionDeleted={handleSessionDeleted}
        selectedCwd={projectCwd}
        onProjectChange={handleProjectChange}
        onToggleSidebar={handleSidebarToggle}
      />
      <div className="sidebar-user" ref={userMenuRef}>
        {userMenuOpen && (
          <div className="sidebar-user-menu" role="menu">
            <CodexUsagePanel usage={codexUsage} />
            <button type="button" role="menuitem" onClick={openSettings}>
              <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 10 3V2.8h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z" /></svg>
              {translate("settings.title")}
            </button>
            <button type="button" role="menuitem" title={translate("settings.advancedFeature")}>
              <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" /><path d="M9.1 9a3 3 0 1 1 5.8 1c0 2-3 2-3 4m.1 4h.01" /></svg>
              {translate("settings.helpFeedback")}
            </button>
            <div className="sidebar-user-menu-separator" />
            <button type="button" role="menuitem" className="is-danger" title={translate("settings.advancedFeature")}>
              <svg viewBox="0 0 24 24"><path d="M10 17l5-5-5-5m5 5H3m10-9h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6" /></svg>
              {translate("settings.logout")}
            </button>
          </div>
        )}
        <button type="button" className="sidebar-user-trigger" onClick={() => setUserMenuOpen((open) => !open)} aria-label={translate("settings.title")} aria-haspopup="menu" aria-expanded={userMenuOpen}>
          <span className="sidebar-user-avatar">S</span>
        </button>
        <DesktopUpdateButton />
      </div>
    </>
  );

  return (
    <>
    <FileDraftStatus coordinator={fileDrafts} onOpen={(path) => handleOpenFile(path, getFileName(path))} />
    <style>{`
      @media (max-width: 640px) {
        .sidebar-overlay-backdrop.sidebar-mobile-pending {
          opacity: 0 !important;
          pointer-events: none !important;
        }
        .sidebar-container.sidebar-mobile-pending.sidebar-open {
          transform: translateX(-100%);
          box-shadow: none;
        }
      }
    `}</style>
    <div style={{ display: "flex", height: "100dvh", overflow: "hidden", background: "var(--bg)" }}>
      {/* Mobile overlay backdrop */}
      <div
        className={`sidebar-overlay-backdrop${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
        onClick={() => setSidebarOpen(false)}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 199,
          background: "rgba(0,0,0,0.4)",
          opacity: sidebarOpen ? 1 : 0,
          pointerEvents: sidebarOpen ? "auto" : "none",
          transition: "opacity 0.25s ease",
        }}
      />

      {/* Left sidebar */}
      <div
        className={`sidebar-container${sidebarOpen ? " sidebar-open" : " sidebar-closed"}${sidebarResizing ? " is-resizing" : ""}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
        style={{
          background: "var(--sidebar-bg)",
          borderRight: "1px solid var(--border)",
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          zIndex: 200,
        }}
      >
        {sidebarContent}
        <div
          className="sidebar-resizer"
          onPointerDown={handleSidebarResizeStart}
          onDoubleClick={handleSidebarResizeReset}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
        />
      </div>

      {/* Center: chat */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0 }}>
        {/* Top bar with sidebar opener */}
        <div ref={topBarRef} className="app-top-bar" style={{ display: "flex", alignItems: "center", flexShrink: 0, height: "var(--app-titlebar-height, 36px)", marginTop: "var(--app-top-bar-offset)", paddingRight: rightPanelOpen ? 0 : "var(--app-window-controls-inset, 0px)" }}>
          {!sidebarOpen && (
            <button
              type="button"
              className="sidebar-open-button"
              onClick={handleSidebarToggle}
              aria-label={translate("sidebar.show")}
              aria-expanded={false}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                width: TOP_BAR_ICON_BUTTON_SIZE, height: "var(--app-titlebar-button-height, 36px)", padding: 0,
                border: "none", cursor: "pointer", flexShrink: 0,
              }}
            />
          )}
          {trajectoryEnabled && draftKey && (
            <div className="conversation-view-switch" role="group" aria-label={translate("chat.viewMode")}>
              <button type="button" aria-pressed={!showTrajectory} onClick={() => setTrajectorySessionKey(null)}>{translate("chat.conversationView")}</button>
              <button ref={trajectoryTabRef} type="button" aria-pressed={showTrajectory} onClick={handleShowTrajectory}>{translate("chat.trajectoryView")}</button>
            </div>
          )}
        </div>

        {/* Chat content */}
        <div style={{ flex: 1, overflow: "hidden", position: "relative" }}>
          {draftKey ? (
            <ChatWindow
              key={sessionKey}
              session={selectedSession}
              draft={composerDraft(draftKey)}
              showTrajectory={showTrajectory}
              newSessionCwd={projectCwd}
              workspaceCwd={activeCwd}
              onDraftWorkspace={handleDraftWorkspace}
              newTaskDraftId={newTaskDraftId}
              showProjectPicker={newTaskShowsProjectPicker}
              onProjectSelect={handleProjectChange}
              onProjectClear={() => handleProjectChange(null)}
              isCurrentChat={isCurrentChat}
              onAgentEnd={handleAgentEnd}
              onSessionCreated={handleSessionCreated}
              onSessionForked={handleSessionForked}
              modelsRefreshKey={modelsRefreshKey}
              sessionReload={sessionReload}
              chatInputRef={chatInputRef}
              onOpenProjectTrust={projectTrust?.requiresTrust && !projectTrust.trusted ? () => {
                setProjectTrustError(null);
                setProjectTrustDialogOpen(true);
              } : undefined}
              onInitialContentReady={handleInitialContentReady}
              onOpenFile={handleOpenLinkedFile}
              onTurnChangesChange={handleTurnChangesChange}
              onOpenChanges={handleOpenChanges}
              playDoneSound={playDoneSound}
              unlockAudio={unlockAudio}
            />
          ) : startupCwdStatus === "validating" ? (
            <div
              role="status"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
               <div style={{ fontSize: 14, color: "var(--text)" }}>{translate("workspace.opening")}</div>
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
                {initialNavigation.requestedCwd}
              </div>
            </div>
          ) : startupCwdStatus === "error" ? (
            <div
              role="alert"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
               <div style={{ fontSize: 14, color: "#dc2626" }}>{translate("workspace.unable")}</div>
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
                {initialNavigation.requestedCwd}
              </div>
              <div style={{ maxWidth: 720, fontSize: 12 }}>{initialCwdError}</div>
            </div>
          ) : initialSidebarLoaded ? (
            activeCwd ? (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: 15 }}>
                 {translate("workspace.selectSession")}
              </div>
            ) : (
              <div style={{ position: "absolute", top: 12, left: 12, display: "flex", alignItems: "flex-start", gap: 8, userSelect: "none", pointerEvents: "none" }}>
                <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.7, flexShrink: 0 }}>
                  <line x1="20" y1="12" x2="4" y2="12" /><polyline points="10 6 4 12 10 18" />
                </svg>
                <div>
                   <div style={{ fontSize: 18, fontWeight: 600, color: "var(--text)", marginBottom: 8 }}>{translate("workspace.getStarted")}</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.8 }}>
                     <span style={{ color: "var(--text-dim)", marginRight: 6 }}>1.</span>{translate("workspace.selectProject")}<br />
                     <span style={{ color: "var(--text-dim)", marginRight: 6 }}>2.</span>{translate("workspace.addModels")}
                  </div>
                </div>
              </div>
            )
          ) : null}
        </div>
      </div>

      {/* 所有内容共用一层标签；文件预览与草稿不随标签切换卸载。 */}
      <div
        className={`right-panel-container${rightPanelOpen ? " right-panel-open" : " right-panel-closed"}${rightPanelResizing ? " is-resizing" : ""}`}
        inert={!rightPanelOpen}
        style={{
          display: "flex",
          flexDirection: "column",
          borderLeft: "1px solid var(--border)",
          background: "var(--bg)",
        }}
      >
        <div className="right-panel-resizer" onPointerDown={handleRightPanelResizeStart} role="separator" aria-orientation="vertical" aria-label="Resize workspace" />
        <div className="right-workspace-titlebar">
          <TabBar
            tabs={artifactTabs}
            activeTabId={activeArtifactId}
            onSelectTab={(id) => dispatchArtifact({ type: "select", id })}
            onCloseTab={(id) => {
              dispatchArtifact({ type: "close", id });
              if (id === "changes") setChangesTarget(null);
            }}
            onOpenHome={() => handleOpenArtifact("home")}
          />
        </div>

        <div ref={rightWorkspaceRef} className="right-workspace-body">
          <div className="artifact-content" hidden={activeArtifact?.kind === "files" && !!activeCwd}>
            {artifactTabs.map((tab) => (
              <section key={tab.id} className="artifact-panel" role="tabpanel" aria-label={tab.kind === "file" ? tab.label : tab.kind}
                hidden={tab.id !== activeArtifactId}>
                {tab.kind === "home" && <ArtifactHome onOpen={handleOpenArtifact} />}
                {tab.kind === "files" && !activeCwd && (
                  <div className="right-workspace-empty">{locale === "zh-CN" ? "请选择项目以浏览文件" : "Select a project to browse its files"}</div>
                )}
                {tab.kind === "changes" && (
                  <ArtifactChanges key={sessionKey}
                    turns={turnChanges?.sessionKey === sessionKey ? turnChanges.turns : []}
                    target={changesTarget?.sessionKey === sessionKey ? changesTarget : null}
                    onTargetHandled={handleChangesTargetHandled}
                    active={rightPanelOpen && tab.id === activeArtifactId} />
                )}
                {tab.kind === "file" && (
                  <div className="artifact-file-content">
                    <FileViewer fileDrafts={fileDrafts} filePath={tab.filePath} cwd={activeCwd ?? undefined}
                      active={rightPanelOpen && tab.id === activeArtifactId}
                      sourceSessionId={tab.sourceSessionId} gitRefreshKey={explorerRefreshKey}
                      initialDisplayMode={tab.initialDisplayMode} diffRequest={tab.diffRequest}
                      explorerToggle={activeCwd && (
                        <button
                          type="button"
                          className={`file-viewer-icon-button${rightExplorerCollapsed ? "" : " is-active"}`}
                          onClick={() => setRightExplorerCollapsed((value) => !value)}
                          title={rightExplorerCollapsed ? "Expand Explorer" : "Collapse Explorer"}
                          aria-label={rightExplorerCollapsed ? "Expand Explorer" : "Collapse Explorer"}
                          aria-expanded={!rightExplorerCollapsed}
                          aria-controls="right-workspace-explorer"
                        >
                          <ExplorerIcon />
                        </button>
                      )}
                      onMentionLines={rightPanelOpen && tab.id === activeArtifactId ? handleFileLineMention : undefined}
                      onOpenFile={(filePath) => handleOpenFile(filePath, getFileName(filePath), { sourceSessionId: tab.sourceSessionId })} />
                  </div>
                )}
              </section>
            ))}
          </div>
          {activeCwd && (
            <>
              <section
                id="right-workspace-explorer"
                hidden={!showExplorer || explorerIsCollapsed}
                className={`right-explorer-pane${rightExplorerResizing ? " is-resizing" : ""}`}
                style={{ width: activeArtifact?.kind === "files" ? "100%" : "min(var(--saved-explorer-width, 230px), calc(100% - 220px))", flex: "0 0 auto" }}
              >
                <div className="right-explorer-toolbar">
                  {activeArtifact?.kind === "files" && (
                    <button type="button" className="right-workspace-icon right-explorer-toggle" aria-label="Explorer" disabled>
                      <ExplorerIcon />
                    </button>
                  )}
                  {rightChangesCount > 0 && (
                    <button type="button" className={`right-workspace-icon${rightChangesCollapsed ? "" : " is-active"}`} onClick={() => setRightChangesCollapsed((value) => !value)} title={`Git: ${rightChangesCount} changed files`} aria-pressed={!rightChangesCollapsed}>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M3 12h6M15 12h6" /></svg>
                    </button>
                  )}
                  <button type="button" className="right-workspace-icon" onClick={() => rightExplorerRef.current?.openUploadPicker()} disabled={rightExplorerUploadBusy} title="Upload files">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m17 8-5-5-5 5M12 3v12" /></svg>
                  </button>
                </div>
                <div className="right-explorer-tree">
                  <FileExplorer
                    ref={rightExplorerRef}
                    cwd={activeCwd}
                    onOpenFile={handleOpenFile}
                    refreshKey={explorerRefreshKey}
                    onAtMention={handleAtMention}
                    onAtMentions={handleAtMentions}
                    onUploadBusyChange={setRightExplorerUploadBusy}
                    changesCollapsed={rightChangesCollapsed}
                    selectedFilePath={activeFileTab?.filePath}
                    onChangesCountChange={setRightChangesCount}
                  />
                </div>
              </section>

              {showExplorer && activeArtifact?.kind === "file" && !rightExplorerCollapsed && (
                <div className="right-workspace-resizer" onPointerDown={handleExplorerResizeStart} role="separator" aria-orientation="vertical" aria-label="Resize Explorer" />
              )}

            </>
          )}
        </div>
      </div>
    </div>
    {/* File panel toggle — always visible at top-right */}
    <button
      className="workspace-panel-toggle"
      onClick={() => setRightPanelOpen((v) => !v)}
       title={rightPanelOpen ? translate("files.hidePanel") : translate("files.showPanel")}
       aria-label={rightPanelOpen ? translate("files.hidePanel") : translate("files.showPanel")}
      style={{
        position: "fixed", top: "var(--app-window-toggle-top, var(--app-top-bar-offset))", right: "var(--app-window-controls-inset, 0px)", zIndex: 300,
        display: "flex", alignItems: "center", justifyContent: "center",
        width: 36, height: "var(--app-titlebar-button-height, 36px)", padding: 0,
        background: "transparent", border: "none",
        color: rightPanelOpen ? "var(--text)" : "var(--text-muted)",
        cursor: "pointer", transition: "color 0.12s",
      }}
      onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.color = rightPanelOpen ? "var(--text)" : "var(--text-muted)"; }}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="15" y1="3" x2="15" y2="21" />
      </svg>
    </button>
    {settingsContext && (
      <SettingsModal
        cwd={settingsContext.cwd}
        projectName={settingsContext.projectName}
        branch={settingsContext.branch}
        sessionId={selectedSession?.id ?? null}
        projectTrusted={!settingsContext.cwd || projectTrust?.trusted === true}
        soundEnabled={soundEnabled}
        onSoundToggle={onSoundToggle}
        trajectoryEnabled={trajectoryEnabled}
        onTrajectoryEnabledChange={handleTrajectoryEnabledChange}
        onClose={() => {
          setSettingsContext(null);
          setProjectTrustDialogOpen(false);
          setModelsRefreshKey((key) => key + 1);
        }}
        onTrustProject={() => setProjectTrustDialogOpen(true)}
        onPluginsReloaded={handlePluginsReloaded}
      />
    )}
    {projectTrustDialogOpen && activeCwd && (
      <ProjectTrustDialog
        cwd={activeCwd}
        busy={projectTrustBusy}
        error={projectTrustError}
        onCancel={() => {
          if (!projectTrustBusy) setProjectTrustDialogOpen(false);
        }}
        onConfirm={() => void handleTrustProject()}
      />
    )}
    </>
  );
}
