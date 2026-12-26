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
import { WorkspacePage } from "./pages/WorkspacePage";
import {
  getHealth,
  getNetworkStatus,
  getWorkspace,
  setApiBaseUrl,
  setUnauthorizedHandler,
} from "./services/api";
import type { AppView, NetworkStatus, Session, WorkspaceInfo } from "./types/api";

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
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatus | null>(null);
  const [profileId, setProfileId] = useState("metal-24gb");
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfo | null>(null);
  const [prefillPrompt, setPrefillPrompt] = useState<string | null>(null);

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
    } catch {
      // daemon temporarily unreachable
    }
  }, []);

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
      if (e.key === "7") setActiveView("workspace");
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [session, paletteOpen]);

  function handleLogin(next: Session) {
    setSession(next);
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
    setActiveView("workbench");
  }

  const handleSignOut = useCallback(() => {
    setSession(null);
    setNetworkStatus(null);
    setWorkspaceInfo(null);
    setPaletteOpen(false);
    setPrefillPrompt(null);
    window.sessionStorage.removeItem(SESSION_KEY);
  }, []);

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
        onNavigate={setActiveView}
        onOpenPalette={() => setPaletteOpen(true)}
        onSignOut={handleSignOut}
      >
        {activeView === "workbench" && (
          <WorkbenchPage
            session={session}
            onRefreshNetwork={() => void refreshStatus()}
            onNavigate={setActiveView}
            workspaceName={workspaceInfo?.name ?? null}
            prefillPrompt={prefillPrompt}
            onConsumePrefill={() => setPrefillPrompt(null)}
          />
        )}
        {activeView === "knowledge" && (
          <KnowledgePage
            session={session}
            onAskWorkbench={handleAskWorkbench}
          />
        )}
        {activeView === "ocr" && (
          <OcrPage session={session} onAskWorkbench={handleAskWorkbench} />
        )}
        {activeView === "sandbox" && <SandboxPage session={session} />}
        {activeView === "workspace" && (
          <WorkspacePage
            session={session}
            onWorkspaceChange={setWorkspaceInfo}
            onAskWorkbench={handleAskWorkbench}
          />
        )}
        {activeView === "models" && <ModelsPage />}
        {activeView === "audit" && <AuditPage session={session} />}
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
