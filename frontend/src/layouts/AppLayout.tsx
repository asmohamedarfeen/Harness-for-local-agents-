import { useState, type ReactNode } from "react";
import { Badge } from "../components/Badge";
import { EgressBadge } from "../components/EgressBadge";
import {
  AuditIcon,
  KnowledgeIcon,
  LogoutIcon,
  MarkIcon,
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
  icon: typeof WorkbenchIcon;
  shortcut: string;
}> = [
  { id: "workbench", label: "Workbench", icon: WorkbenchIcon, shortcut: "1" },
  { id: "knowledge", label: "Knowledge", icon: KnowledgeIcon, shortcut: "2" },
  { id: "ocr", label: "OCR Studio", icon: ScanIcon, shortcut: "3" },
  { id: "sandbox", label: "Sandbox", icon: SandboxIcon, shortcut: "4" },
  { id: "models", label: "Models", icon: ModelsIcon, shortcut: "5" },
  { id: "audit", label: "Audit", icon: AuditIcon, shortcut: "6" },
];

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

  return (
    <div className="flex min-h-[100dvh] bg-[#fbfbfa] text-[#2f3437]">
      {/* Sidebar */}
      <aside
        className={`sticky top-0 flex h-[100dvh] shrink-0 flex-col border-r border-[#eaeaea] bg-white transition-[width] duration-200 ${
          collapsed ? "w-[64px]" : "w-[240px]"
        }`}
        style={{ transitionTimingFunction: "cubic-bezier(0.23, 1, 0.32, 1)" }}
      >
        {/* Brand row */}
        <div
          className={`flex h-14 items-center border-b border-[#eaeaea] ${
            collapsed ? "justify-center px-2" : "justify-between px-4"
          }`}
        >
          {!collapsed && (
            <button
              type="button"
              onClick={() => onNavigate("workbench")}
              className="flex items-center gap-2.5 text-left"
            >
              <MarkIcon className="h-5 w-5 text-[#111111]" />
              <span className="text-[14px] font-semibold tracking-[-0.015em] text-[#111111]">
                LocalCodex
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="btn-press btn-ghost flex h-7 w-7 items-center justify-center"
          >
            <SidebarIcon className="h-4 w-4" />
          </button>
        </div>

        {/* Command Palette trigger */}
        <div className={`px-3 pt-3 ${collapsed ? "flex justify-center" : ""}`}>
          <button
            type="button"
            onClick={onOpenPalette}
            title="Open command palette (Cmd+K)"
            className={`btn-press flex items-center rounded-md border border-[#eaeaea] bg-[#fbfbfa] text-[12px] text-[#787774] hover:border-[#d8d7d2] hover:text-[#111111] ${
              collapsed
                ? "h-8 w-8 justify-center"
                : "w-full justify-between px-2.5 py-1.5"
            }`}
          >
            <span className="flex items-center gap-2">
              <SearchIcon className="h-3.5 w-3.5" />
              {!collapsed && <span>Search</span>}
            </span>
            {!collapsed && <kbd className="kbd-key">⌘K</kbd>}
          </button>
        </div>

        {/* Navigation */}
        <nav className="flex-1 space-y-0.5 px-2.5 py-4" aria-label="Primary">
          {!collapsed && (
            <div className="px-2 pb-1.5 text-[10px] font-medium uppercase tracking-[0.08em] text-[#9b9a97]">
              Workspace
            </div>
          )}
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                title={collapsed ? item.label : undefined}
                className={`btn-press flex w-full items-center rounded-md text-[13px] ${
                  collapsed ? "justify-center py-2" : "justify-between px-2.5 py-2"
                } ${
                  active
                    ? "bg-[#f4f3ef] font-medium text-[#111111]"
                    : "text-[#55544f] hover:bg-[#f4f3ef]/70 hover:text-[#111111]"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon
                    className={`h-4 w-4 ${active ? "text-[#111111]" : "text-[#787774]"}`}
                  />
                  {!collapsed && <span>{item.label}</span>}
                </span>
                {!collapsed && (
                  <span className="font-mono-data text-[10px] text-[#9b9a97]">
                    {item.shortcut}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Bottom status & account */}
        <div className="space-y-3 border-t border-[#eaeaea] p-3">
          {!collapsed && (
            <div className="flex flex-col gap-1.5 px-1">
              <EgressBadge status={networkStatus} />
              <span className="font-mono-data text-[11px] text-[#787774]">
                profile · {profileId}
              </span>
            </div>
          )}

          <div
            className={`flex items-center ${
              collapsed ? "flex-col gap-2" : "justify-between gap-2 px-1"
            }`}
          >
            {!collapsed && (
              <div className="min-w-0">
                <div className="truncate text-[13px] font-medium text-[#111111]">
                  {session.username}
                </div>
                <div className="mt-0.5">
                  <Badge tone={session.role === "admin" ? "blue" : session.role === "reviewer" ? "yellow" : "neutral"}>
                    {session.role}
                  </Badge>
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
      </aside>

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top subtle utility strip */}
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between border-b border-[#eaeaea] bg-[#fbfbfa]/90 px-6 backdrop-blur-sm md:px-10">
          <div className="flex items-center gap-3 text-[12px] text-[#787774]">
            <span className="capitalize text-[#111111] font-medium">
              {activeView === "models"
                ? "Models & Hardware"
                : activeView === "knowledge"
                  ? "Knowledge Base"
                  : activeView === "ocr"
                    ? "OCR & P&ID Studio"
                    : activeView === "sandbox"
                      ? "Sandbox & Deliverables"
                    : activeView === "audit"
                      ? "Audit Ledger"
                      : "Workbench"}
            </span>
            <span className="text-[#d8d7d2]">/</span>
            <span className="font-mono-data hidden sm:inline">{session.apiBaseUrl}</span>
          </div>
          <div className="flex items-center gap-2.5">
            <EgressBadge status={networkStatus} compact />
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1040px] flex-1 px-6 py-10 md:px-10 md:py-12">
          {children}
        </main>
      </div>
    </div>
  );
}
