import { useCallback, useEffect, useState } from "react";
import { CommandPalette } from "./components/CommandPalette";
import { AppLayout } from "./layouts/AppLayout";
import { AuditPage } from "./pages/AuditPage";
import { KnowledgePage } from "./pages/KnowledgePage";
import { LoginPage } from "./pages/LoginPage";
import { ModelsPage } from "./pages/ModelsPage";
import { OcrPage } from "./pages/OcrPage";
import { SandboxPage } from "./pages/SandboxPage";
import { WorkbenchPage } from "./pages/WorkbenchPage";
import {
  deleteConversation,
  getHealth,
  getNetworkStatus,
  getWorkspace,
  listConversations,
  setApiBaseUrl,
  setUnauthorizedHandler,
} from "./services/api";
import type {
  AppView,
  ConversationSummary,
  NetworkStatus,
  Session,
  WorkspaceInfo,
} from "./types/api";

const SESSION_KEY = "localcodex.session";

function loadSession(): Session | null {
  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Session;
    if (parsed.token && parsed.apiBaseUrl) {
      setApiBaseUrl(parsed.apiBaseUrl);
      return parsed;
    }
  } catch {
    // ignore corrupt session storage
  }
  return null;
}

export function App() {
  const [session, setSession] = useState<Session | null>(() => loadSession());
  const [activeView, setActiveView] = useState<AppView>("workbench");
  const [mountedViews, setMountedViews] = useState<Set<AppView>>(
    () => new Set(["workbench"]),
  );
  const [busyViews, setBusyViews] = useState<Partial<Record<AppView, boolean>>>(
    {},
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatus | null>(null);
  const [profileId, setProfileId] = useState("metal-24gb");
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfo | null>(null);
  const [prefillPrompt, setPrefillPrompt] = useState<string | null>(null);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(
    null,
  );
  const [newChatCounter, setNewChatCounter] = useState(0);
  const [selectConvRequest, setSelectConvRequest] = useState<{
    id: string;
    seq: number;
  } | null>(null);

  const refreshConversations = useCallback(async () => {
    if (!session) return;
    try {
      const res = await listConversations(session.token);
      setConversations(res.conversations ?? []);
    } catch {
      // daemon temporarily unreachable or older backend
    }
  }, [session]);

  const refreshStatus = useCallback(async () => {
    try {
      const [net, health] = await Promise.all([getNetworkStatus(), getHealth()]);
      setNetworkStatus(net);
      setProfileId(health.profile_id || "metal-24gb");
      try {
        const ws = await getWorkspace();
        setWorkspaceInfo(ws);
      } catch {
        // older daemon or unavailable workspace endpoint
      }
      await refreshConversations();
    } catch {
      // daemon temporarily unreachable
    }
  }, [refreshConversations]);

  useEffect(() => {
    if (!session) return;
    void refreshStatus();
    const timer = window.setInterval(() => void refreshStatus(), 15000);
    return () => window.clearInterval(timer);
  }, [session, refreshStatus]);

  useEffect(() => {
    if (!session) return;
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (paletteOpen) return;
      const target = e.target as HTMLElement | null;
      const inInput =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable;
      if (inInput) return;
      if (e.key === "1") setActiveView("workbench");
      if (e.key === "2") setActiveView("knowledge");
      if (e.key === "3") setActiveView("ocr");
      if (e.key === "4") setActiveView("sandbox");
      if (e.key === "5") setActiveView("models");
      if (e.key === "6") setActiveView("audit");
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [session, paletteOpen]);

  useEffect(() => {
    setMountedViews((prev) => {
      if (prev.has(activeView)) return prev;
      const next = new Set(prev);
      next.add(activeView);
      return next;
    });
  }, [activeView]);

  const handleWorkbenchBusy = useCallback(
    (b: boolean) => setBusyViews((p) => (p.workbench === b ? p : { ...p, workbench: b })),
    [],
  );

  const handleOcrBusy = useCallback(
    (b: boolean) => setBusyViews((p) => (p.ocr === b ? p : { ...p, ocr: b })),
    [],
  );

  function handleLogin(next: Session) {
    setSession(next);
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
    setActiveView("workbench");
    setMountedViews(new Set(["workbench"]));
    setBusyViews({});
    setConversations([]);
    setActiveConversationId(null);
    setSelectConvRequest(null);
  }

  const handleSignOut = useCallback(() => {
    setSession(null);
    setNetworkStatus(null);
    setWorkspaceInfo(null);
    setPaletteOpen(false);
    setPrefillPrompt(null);
    setConversations([]);
    setActiveConversationId(null);
    setSelectConvRequest(null);
    setMountedViews(new Set(["workbench"]));
    setBusyViews({});
    window.sessionStorage.removeItem(SESSION_KEY);
  }, []);

  const handleNewChat = useCallback(() => {
    setNewChatCounter((c) => c + 1);
    setActiveConversationId(null);
    setActiveView("workbench");
  }, []);

  const handleSelectConversation = useCallback((id: string) => {
    setActiveConversationId(id);
    setSelectConvRequest((p) => ({ id, seq: (p?.seq ?? 0) + 1 }));
    setActiveView("workbench");
  }, []);

  const handleDeleteConversation = useCallback(
    async (id: string) => {
      if (!session) return;
      try {
        await deleteConversation(session.token, id);
        await refreshConversations();
        if (activeConversationId === id) {
          handleNewChat();
        }
      } catch {
        // keep current state on failure
      }
    },
    [session, refreshConversations, activeConversationId, handleNewChat],
  );

  useEffect(() => {
    setUnauthorizedHandler(handleSignOut);
    return () => setUnauthorizedHandler(null);
  }, [handleSignOut]);

  function handleAskWorkbench(prompt: string) {
    setPrefillPrompt(prompt);
    setActiveView("workbench");
  }

  if (!session) {
    return <LoginPage onLogin={handleLogin} />;
  }

  return (
    <>
      <AppLayout
        session={session}
        activeView={activeView}
        networkStatus={networkStatus}
        profileId={profileId}
        busyViews={busyViews}
        conversations={conversations}
        activeConversationId={activeConversationId}
        onSelectConversation={handleSelectConversation}
        onNewChat={handleNewChat}
        onDeleteConversation={(id) => void handleDeleteConversation(id)}
        onNavigate={setActiveView}
        onOpenPalette={() => setPaletteOpen(true)}
        onSignOut={handleSignOut}
      >
        {mountedViews.has("workbench") && (
          <div
            className={activeView === "workbench" ? "" : "hidden"}
            aria-hidden={activeView !== "workbench"}
          >
            <WorkbenchPage
              session={session}
              onRefreshNetwork={() => void refreshStatus()}
              onNavigate={setActiveView}
              workspaceInfo={workspaceInfo}
              onWorkspaceChange={setWorkspaceInfo}
              prefillPrompt={prefillPrompt}
              onConsumePrefill={() => setPrefillPrompt(null)}
              isActive={activeView === "workbench"}
              onBusyChange={handleWorkbenchBusy}
              selectConversationRequest={selectConvRequest}
              newChatSignal={newChatCounter}
              onActiveConversationChange={setActiveConversationId}
              onConversationsChanged={() => void refreshConversations()}
            />
          </div>
        )}
        {mountedViews.has("knowledge") && (
          <div
            className={activeView === "knowledge" ? "" : "hidden"}
            aria-hidden={activeView !== "knowledge"}
          >
            <KnowledgePage
              session={session}
              onAskWorkbench={handleAskWorkbench}
            />
          </div>
        )}
        {mountedViews.has("ocr") && (
          <div
            className={activeView === "ocr" ? "" : "hidden"}
            aria-hidden={activeView !== "ocr"}
          >
            <OcrPage
              session={session}
              onAskWorkbench={handleAskWorkbench}
              onBusyChange={handleOcrBusy}
            />
          </div>
        )}
        {mountedViews.has("sandbox") && (
          <div
            className={activeView === "sandbox" ? "" : "hidden"}
            aria-hidden={activeView !== "sandbox"}
          >
            <SandboxPage session={session} />
          </div>
        )}
        {mountedViews.has("models") && (
          <div
            className={activeView === "models" ? "" : "hidden"}
            aria-hidden={activeView !== "models"}
          >
            <ModelsPage />
          </div>
        )}
        {mountedViews.has("audit") && (
          <div
            className={activeView === "audit" ? "" : "hidden"}
            aria-hidden={activeView !== "audit"}
          >
            <AuditPage session={session} />
          </div>
        )}
      </AppLayout>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onNavigate={setActiveView}
        onRefresh={() => void refreshStatus()}
        onSignOut={handleSignOut}
      />
    </>
  );
}
