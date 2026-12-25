import { useEffect, useState, type ReactNode } from "react";
import { Badge } from "../components/Badge";
import { EgressBadge } from "../components/EgressBadge";
import {
  AuditIcon,
  CloseIcon,
  CpuIcon,
  KnowledgeIcon,
  LogoutIcon,
  MarkIcon,
  MenuIcon,
  ModelsIcon,
  SandboxIcon,
  ScanIcon,
  SearchIcon,
  SidebarIcon,
  WorkbenchIcon,
} from "../components/Icons";
import type { AppView, NetworkStatus, Session } from "../types/api";

interface AppLayoutProps {
  session: Session;
  activeView: AppView;
  networkStatus: NetworkStatus | null;
  profileId: string;
  onNavigate: (view: AppView) => void;
  onOpenPalette: () => void;
  onSignOut: () => void;
  children: ReactNode;
}

const NAV_ITEMS: Array<{
  id: AppView;
  label: string;
  title: string;
  desc: string;
  icon: typeof WorkbenchIcon;
  shortcut: string;
}> = [
  {
    id: "workbench",
    label: "Workbench",
    title: "Workbench",
    desc: "Interactive local agent session",
    icon: WorkbenchIcon,
    shortcut: "1",
  },
  {
    id: "knowledge",
    label: "Knowledge",
    title: "Knowledge Base",
    desc: "Local SQLite RAG index",
    icon: KnowledgeIcon,
    shortcut: "2",
  },
  {
    id: "ocr",
    label: "OCR Studio",
    title: "OCR & P&ID Studio",
    desc: "Vision extraction & schematic parsing",
    icon: ScanIcon,
    shortcut: "3",
  },
  {
    id: "sandbox",
    label: "Sandbox",
    title: "Sandbox & Deliverables",
    desc: "Isolated code execution & exports",
    icon: SandboxIcon,
    shortcut: "4",
  },
  {
    id: "models",
    label: "Models",
    title: "Models & Hardware",
    desc: "Runtime routing & memory allocation",
    icon: ModelsIcon,
    shortcut: "5",
  },
  {
    id: "audit",
    label: "Audit",
    title: "Audit Ledger",
    desc: "Tamper-evident SHA-256 event chain",
    icon: AuditIcon,
    shortcut: "6",
  },
];

function getInitials(name: string): string {
  const parts = name
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (parts.length === 0) return "OP";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function AppLayout({
  session,
  activeView,
  networkStatus,
  profileId,
  onNavigate,
  onOpenPalette,
  onSignOut,
  children,
}: AppLayoutProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  const activeMeta =
    NAV_ITEMS.find((item) => item.id === activeView) ?? NAV_ITEMS[0];

  useEffect(() => {
    if (!mobileOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setMobileOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileOpen]);

  function handleNavigate(view: AppView) {
    onNavigate(view);
    setMobileOpen(false);
  }

  function renderRailContent(isCollapsed: boolean, isMobileDrawer: boolean) {
    return (
      <>
        {/* Brand row */}
        <div
          className={`flex h-14 shrink-0 items-center border-b border-[#e4e1d8] ${
            isCollapsed ? "justify-center px-2" : "justify-between px-4"
          }`}
        >
          {!isCollapsed && (
            <button
              type="button"
              onClick={() => handleNavigate("workbench")}
              className="flex items-center gap-2.5 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#141310] text-[#f8f7f3]">
                <MarkIcon className="h-4 w-4" />
              </span>
              <span className="text-[14px] font-semibold tracking-[-0.02em] text-[#141310]">
                LocalCodex
              </span>
            </button>
          )}
          {isMobileDrawer ? (
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              title="Close navigation"
              aria-label="Close navigation"
              className="btn-press btn-ghost flex h-8 w-8 items-center justify-center"
            >
              <CloseIcon className="h-4 w-4" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              title={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
              aria-label={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
              className="btn-press btn-ghost flex h-8 w-8 items-center justify-center"
            >
              <SidebarIcon className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Command Palette trigger */}
        <div className={`px-3 pt-3.5 ${isCollapsed ? "flex justify-center" : ""}`}>
          <button
            type="button"
            onClick={() => {
              setMobileOpen(false);
              onOpenPalette();
            }}
            title="Open command palette (Cmd+K)"
            aria-label="Open command palette"
            className={`btn-press flex items-center rounded-lg border border-[#e4e1d8] bg-white text-[12px] text-[#5c5950] hover:border-[#cfcbc0] hover:text-[#141310] ${
              isCollapsed
                ? "h-9 w-9 justify-center"
                : "w-full justify-between px-3 py-1.5"
            }`}
          >
            <span className="flex items-center gap-2">
              <SearchIcon className="h-3.5 w-3.5 shrink-0" />
              {!isCollapsed && <span>Jump to...</span>}
            </span>
            {!isCollapsed && <kbd className="kbd-key">⌘K</kbd>}
          </button>
        </div>

        {/* Primary navigation */}
        <nav
          className="flex-1 overflow-y-auto px-2.5 py-4"
          aria-label="Primary"
        >
          {!isCollapsed && (
            <div className="px-2.5 pb-1.5 text-[10px] font-medium uppercase tracking-[0.09em] text-[#6f6b61]">
              Workspace
            </div>
          )}
          <div className="space-y-0.5">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = activeView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleNavigate(item.id)}
                  title={isCollapsed ? item.label : undefined}
                  aria-current={active ? "page" : undefined}
                  className={`btn-press flex w-full items-center rounded-lg border text-[13px] ${
                    isCollapsed
                      ? "justify-center py-2.5"
                      : "justify-between px-2.5 py-2"
                  } ${
                    active
                      ? "border-[#e4e1d8] bg-white font-medium text-[#141310]"
                      : "border-transparent text-[#5c5950] hover:bg-[#eae6dc]/75 hover:text-[#141310]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        active ? "text-[#141310]" : "text-[#6f6b61]"
                      }`}
                    />
                    {!isCollapsed && (
                      <span className="truncate">{item.label}</span>
                    )}
                  </span>
                  {!isCollapsed && (
                    <span className="ml-2 flex shrink-0 items-center gap-1.5">
                      {active && (
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-1.5 rounded-full bg-[#23533a]"
                        />
                      )}
                      <kbd className="font-mono-data text-[10px] text-[#6f6b61]">
                        {item.shortcut}
                      </kbd>
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </nav>

        {/* Bottom status & account */}
        <div className="shrink-0 space-y-3 border-t border-[#e4e1d8] p-3">
          {!isCollapsed && (
            <div className="space-y-1.5 px-1">
              <EgressBadge status={networkStatus} />
              <div className="flex items-center gap-1.5 text-[11px] text-[#5c5950]">
                <CpuIcon className="h-3.5 w-3.5 shrink-0 text-[#6f6b61]" />
                <span className="font-mono-data truncate">{profileId}</span>
              </div>
            </div>
          )}

          <div
            className={`flex items-center ${
              isCollapsed ? "flex-col gap-2" : "justify-between gap-2 px-1"
            }`}
          >
            {isCollapsed ? (
              <div
                title={`${session.username} (${session.role})`}
                className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#eae6dc] text-[11px] font-semibold text-[#141310]"
              >
                {getInitials(session.username)}
              </div>
            ) : (
              <div className="flex min-w-0 items-center gap-2.5">
                <div
                  aria-hidden="true"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#e4e1d8] bg-[#eae6dc] text-[11px] font-semibold text-[#141310]"
                >
                  {getInitials(session.username)}
                </div>
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-medium text-[#141310]">
                    {session.username}
                  </div>
                  <div className="mt-0.5">
                    <Badge
                      tone={
                        session.role === "admin"
                          ? "blue"
                          : session.role === "reviewer"
                            ? "yellow"
                            : "neutral"
                      }
                    >
                      {session.role}
                    </Badge>
                  </div>
                </div>
              </div>
            )}
            <button
              type="button"
              onClick={onSignOut}
              title="Sign out"
              aria-label="Sign out"
              className="btn-press btn-ghost flex h-8 w-8 shrink-0 items-center justify-center"
            >
              <LogoutIcon className="h-4 w-4" />
            </button>
          </div>
        </div>
      </>
    );
  }

  return (
    <div className="flex min-h-[100dvh] bg-[#f8f7f3] text-[#2d2b26]">
      {/* Accessible skip link */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[60] focus:rounded-lg focus:bg-[#141310] focus:px-3.5 focus:py-2 focus:text-[13px] focus:font-medium focus:text-white"
      >
        Skip to main content
      </a>

      {/* Desktop Left Rail */}
      <aside
        className={`sticky top-0 hidden h-[100dvh] shrink-0 flex-col border-r border-[#e4e1d8] bg-[#f4f2ec] transition-[width] duration-200 md:flex ${
          collapsed ? "w-[64px]" : "w-[248px]"
        }`}
        style={{ transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)" }}
      >
        {renderRailContent(collapsed, false)}
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div
          className="animate-fade fixed inset-0 z-40 flex bg-[#141310]/25 backdrop-blur-[2px] md:hidden"
          onClick={() => setMobileOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
        >
          <aside
            className="animate-drawer-in flex h-full w-[264px] max-w-[82vw] flex-col border-r border-[#e4e1d8] bg-[#f4f2ec]"
            onClick={(e) => e.stopPropagation()}
          >
            {renderRailContent(false, true)}
          </aside>
        </div>
      )}

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Sticky Top Utility Bar */}
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-[#e4e1d8] bg-[#f8f7f3]/92 px-4 backdrop-blur-sm sm:px-8 md:px-10">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation menu"
              className="btn-press btn-ghost -ml-1.5 flex h-9 w-9 shrink-0 items-center justify-center md:hidden"
            >
              <MenuIcon className="h-4 w-4" />
            </button>
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-[#141310]">
                {activeMeta.title}
              </span>
              <span
                aria-hidden="true"
                className="hidden text-[#cfcbc0] lg:inline"
              >
                /
              </span>
              <span className="hidden truncate text-[12px] text-[#5c5950] lg:inline">
                {activeMeta.desc}
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span
              title={`Active local daemon: ${session.apiBaseUrl}`}
              className="font-mono-data hidden items-center rounded-full border border-[#e4e1d8] bg-white px-2.5 py-0.5 text-[11px] text-[#5c5950] xl:inline-flex"
            >
              {session.apiBaseUrl}
            </span>
            <span
              title={`Hardware profile: ${profileId}`}
              className="font-mono-data hidden items-center gap-1.5 rounded-full border border-[#e4e1d8] bg-[#f2f0ea] px-2.5 py-0.5 text-[11px] text-[#2d2b26] sm:inline-flex"
            >
              <CpuIcon className="h-3 w-3 text-[#5c5950]" />
              <span>{profileId}</span>
            </span>
            <EgressBadge status={networkStatus} compact />
          </div>
        </header>

        <main
          id="main-content"
          className="mx-auto w-full max-w-[1320px] flex-1 px-5 py-7 sm:px-8 md:px-10 md:py-9"
        >
          {children}
        </main>
      </div>
    </div>
  );
}
