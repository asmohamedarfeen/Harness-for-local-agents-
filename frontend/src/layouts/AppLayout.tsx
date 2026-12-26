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
  PlusIcon,
  SandboxIcon,
  ScanIcon,
  SearchIcon,
  SidebarIcon,
  TrashIcon,
  WorkbenchIcon,
} from "../components/Icons";
import { logout } from "../services/api";
import type {
  AppView,
  ConversationSummary,
  NetworkStatus,
  Session,
} from "../types/api";

interface AppLayoutProps {
  session: Session;
  activeView: AppView;
  networkStatus: NetworkStatus | null;
  profileId: string;
  busyViews?: Partial<Record<AppView, boolean>>;
  conversations?: ConversationSummary[];
  activeConversationId?: string | null;
  onSelectConversation?: (id: string) => void;
  onNewChat?: () => void;
  onDeleteConversation?: (id: string) => void;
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
  busyViews,
  conversations = [],
  activeConversationId = null,
  onSelectConversation,
  onNewChat,
  onDeleteConversation,
  onNavigate,
  onOpenPalette,
  onSignOut,
  children,
}: AppLayoutProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  const sortedConversations = [...conversations].sort(
    (a, b) => b.updated_at_ms - a.updated_at_ms,
  );
  const canDeleteChat = session.role !== "reviewer" && Boolean(onDeleteConversation);

  const activeMeta =
    NAV_ITEMS.find((item) => item.id === activeView) ?? NAV_ITEMS[0];
  const ActiveIcon = activeMeta.icon;

  useEffect(() => {
    if (!mobileOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setMobileOpen(false);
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
          className={`flex h-[50px] shrink-0 items-center border-b border-[#e4e4e7] ${
            isCollapsed ? "justify-center px-2" : "justify-between px-3.5"
          }`}
        >
          {!isCollapsed && (
            <button
              type="button"
              onClick={() => handleNavigate("workbench")}
              className="flex items-center gap-2 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <span className="flex h-6 w-6 items-center justify-center rounded-[7px] bg-gradient-to-b from-[#232329] to-[#09090b] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_1px_2px_rgba(9,9,11,0.2)]">
                <MarkIcon className="h-3.5 w-3.5" />
              </span>
              <span className="text-[13.5px] font-semibold tracking-[-0.025em] text-[#09090b]">
                LocalCodex
              </span>
            </button>
          )}
          {isMobileDrawer ? (
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              aria-label="Close navigation"
              className="btn-press btn-ghost flex h-7 w-7 items-center justify-center"
            >
              <CloseIcon className="h-4 w-4" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              title={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
              aria-label={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
              className="btn-press btn-ghost flex h-7 w-7 items-center justify-center"
            >
              <SidebarIcon className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Command Palette trigger */}
        <div className={`px-2.5 pt-3 ${isCollapsed ? "flex justify-center" : ""}`}>
          <button
            type="button"
            onClick={() => {
              setMobileOpen(false);
              onOpenPalette();
            }}
            title="Search commands (Cmd+K)"
            aria-label="Open command palette"
            className={`btn-press flex items-center rounded-lg border border-[#e4e4e7] bg-[#f6f6f7] text-[12px] text-[#71717a] shadow-[inset_0_1px_1px_rgba(9,9,11,0.03)] hover:border-[#d4d4d8] hover:bg-white hover:text-[#09090b] ${
              isCollapsed
                ? "h-8 w-8 justify-center"
                : "w-full justify-between px-2.5 py-1.5"
            }`}
          >
            <span className="flex items-center gap-2">
              <SearchIcon className="h-3.5 w-3.5 shrink-0" />
              {!isCollapsed && <span>Search...</span>}
            </span>
            {!isCollapsed && (
              <span className="inline-flex items-center gap-0.5">
                <kbd className="kbd-key">⌘</kbd>
                <kbd className="kbd-key">K</kbd>
              </span>
            )}
          </button>
        </div>

        {/* Primary navigation + Chat History */}
        <div
          className={`flex min-h-0 flex-1 flex-col px-2.5 py-3 ${
            isCollapsed ? "overflow-y-auto" : ""
          }`}
        >
          <nav className="shrink-0 space-y-0.5" aria-label="Primary">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = activeView === item.id;
              const busy = Boolean(busyViews?.[item.id]);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleNavigate(item.id)}
                  title={isCollapsed ? item.label : undefined}
                  aria-current={active ? "page" : undefined}
                  className={`relative flex w-full items-center rounded-lg text-[13px] transition-all duration-150 ${
                    isCollapsed
                      ? "justify-center py-2"
                      : "justify-between px-2.5 py-1.5"
                  } ${
                    active
                      ? "bg-[#f1f1f3] font-medium text-[#09090b] shadow-[inset_0_0_0_1px_rgba(9,9,11,0.055)]"
                      : "text-[#52525b] hover:bg-[#f6f6f7] hover:text-[#09090b]"
                  }`}
                >
                  {active && (
                    <span
                      aria-hidden="true"
                      className="absolute top-1.5 bottom-1.5 left-0 w-[2.5px] rounded-full bg-[#09090b]"
                    />
                  )}
                  {isCollapsed && busy && (
                    <span
                      className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[#2563eb] animate-soft-pulse"
                      title="Running in background"
                    />
                  )}
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        active ? "text-[#09090b]" : "text-[#71717a]"
                      }`}
                    />
                    {!isCollapsed && (
                      <span className="truncate">{item.label}</span>
                    )}
                    {!isCollapsed && busy && (
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#2563eb] animate-soft-pulse"
                        title="Running in background"
                      />
                    )}
                  </span>
                  {!isCollapsed && (
                    <kbd
                      className={`kbd-key text-[9.5px] ${
                        active ? "text-[#27272a]" : "opacity-75"
                      }`}
                    >
                      {item.shortcut}
                    </kbd>
                  )}
                </button>
              );
            })}
          </nav>

          {!isCollapsed && (
            <section
              aria-label="Chats"
              className="mt-3 flex min-h-0 flex-1 flex-col border-t border-[#e4e4e7] pt-3"
            >
              <div className="flex shrink-0 items-center justify-between px-1">
                <span className="text-[10.5px] font-semibold tracking-wider text-[#71717a] uppercase">
                  Chats
                </span>
                {onNewChat && (
                  <button
                    type="button"
                    onClick={() => {
                      onNewChat();
                      if (isMobileDrawer) setMobileOpen(false);
                    }}
                    className="btn-press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[#52525b] hover:bg-[#f1f1f3] hover:text-[#09090b]"
                    title="Start a new chat"
                  >
                    <PlusIcon className="h-3 w-3" />
                    <span>New</span>
                  </button>
                )}
              </div>

              <div className="mt-1.5 flex-1 space-y-0.5 overflow-y-auto pr-0.5">
                {sortedConversations.length === 0 ? (
                  <div className="px-2 py-2 text-[11.5px] text-[#a1a1aa]">
                    No chats yet
                  </div>
                ) : (
                  sortedConversations.map((conv) => {
                    const isActive = conv.id === activeConversationId;
                    const label = conv.title?.trim() || "Untitled chat";
                    return (
                      <div
                        key={conv.id}
                        className="group relative flex items-center"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            onSelectConversation?.(conv.id);
                            if (isMobileDrawer) setMobileOpen(false);
                          }}
                          title={label}
                          aria-current={isActive ? "true" : undefined}
                          className={`flex w-full items-center rounded-md px-2 py-1.5 text-left text-[12px] transition-colors ${
                            canDeleteChat ? "pr-7" : ""
                          } ${
                            isActive
                              ? "bg-[#f1f1f3] font-medium text-[#09090b]"
                              : "text-[#52525b] hover:bg-[#f6f6f7] hover:text-[#09090b]"
                          }`}
                        >
                          <span className="truncate">{label}</span>
                        </button>
                        {canDeleteChat && (
                          <button
                            type="button"
                            aria-label="Delete chat"
                            title="Delete chat"
                            onClick={(e) => {
                              e.stopPropagation();
                              onDeleteConversation?.(conv.id);
                            }}
                            className="absolute right-1 flex h-5 w-5 items-center justify-center rounded text-[#71717a] opacity-0 transition-opacity hover:bg-[#e4e4e7]/80 hover:text-[#dc2626] focus-visible:opacity-100 group-hover:opacity-100"
                          >
                            <TrashIcon className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </section>
          )}
        </div>

        {/* Runtime status block + Account footer */}
        <div className="shrink-0 space-y-2 border-t border-[#e4e4e7] p-2.5">
          {!isCollapsed && (
            <div className="surface-inset flex items-center justify-between gap-2 px-2.5 py-1.5">
              <EgressBadge status={networkStatus} compact />
              <span
                title={`Hardware profile: ${profileId}`}
                className="font-mono-data truncate text-[10.5px] text-[#52525b]"
              >
                {profileId}
              </span>
            </div>
          )}

          <div
            className={`flex items-center ${
              isCollapsed ? "flex-col gap-2" : "justify-between gap-2 px-0.5"
            }`}
          >
            {isCollapsed ? (
              <div
                title={`${session.username} (${session.role})`}
                className="flex h-7 w-7 items-center justify-center rounded-md bg-gradient-to-b from-[#232329] to-[#09090b] text-[10.5px] font-semibold text-white shadow-[0_1px_2px_rgba(9,9,11,0.16)]"
              >
                {getInitials(session.username)}
              </div>
            ) : (
              <div className="flex min-w-0 items-center gap-2">
                <div
                  aria-hidden="true"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-gradient-to-b from-[#232329] to-[#09090b] text-[10.5px] font-semibold text-white shadow-[0_1px_2px_rgba(9,9,11,0.16)]"
                >
                  {getInitials(session.username)}
                </div>
                <div className="min-w-0">
                  <div className="truncate text-[12.5px] font-medium leading-tight text-[#09090b]">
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
                      className="px-1.5 py-0 text-[10px]"
                    >
                      {session.role}
                    </Badge>
                  </div>
                </div>
              </div>
            )}
            <button
              type="button"
              onClick={() => {
                void logout(session.token).finally(() => onSignOut());
              }}
              title="Sign out"
              aria-label="Sign out"
              className="btn-press btn-ghost flex h-7 w-7 shrink-0 items-center justify-center"
            >
              <LogoutIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </>
    );
  }

  return (
    <div className="flex min-h-[100dvh] bg-[#f6f6f7] text-[#27272a]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2.5 focus:left-2.5 focus:z-[60] focus:rounded-md focus:bg-[#09090b] focus:px-3 focus:py-1.5 focus:text-[12.5px] focus:font-medium focus:text-white"
      >
        Skip to main content
      </a>

      {/* Desktop Sidebar */}
      <aside
        className={`sticky top-0 hidden h-[100dvh] shrink-0 flex-col border-r border-[#e4e4e7] bg-white transition-[width] duration-150 md:flex ${
          collapsed ? "w-[60px]" : "w-[232px]"
        }`}
        style={{ transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)" }}
      >
        {renderRailContent(collapsed, false)}
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div
          className="animate-fade fixed inset-0 z-40 flex bg-[#09090b]/28 backdrop-blur-[2px] md:hidden"
          onClick={() => setMobileOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
        >
          <aside
            className="animate-drawer-in flex h-full w-[248px] max-w-[82vw] flex-col border-r border-[#e4e4e7] bg-white shadow-[0_16px_40px_-12px_rgba(9,9,11,0.2)]"
            onClick={(e) => e.stopPropagation()}
          >
            {renderRailContent(false, true)}
          </aside>
        </div>
      )}

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-[50px] shrink-0 items-center justify-between gap-3 border-b border-[#e4e4e7] bg-white/85 px-4 backdrop-blur-md md:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation menu"
              className="btn-press btn-ghost -ml-1.5 flex h-8 w-8 shrink-0 items-center justify-center md:hidden"
            >
              <MenuIcon className="h-4 w-4" />
            </button>
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[#e4e4e7] bg-[#f6f6f7] text-[#09090b]">
              <ActiveIcon className="h-3.5 w-3.5" />
            </span>
            <span className="truncate text-[13.5px] font-semibold tracking-[-0.02em] text-[#09090b]">
              {activeMeta.label}
            </span>
            <span
              aria-hidden="true"
              className="hidden h-4 w-px bg-[#e4e4e7] lg:block"
            />
            <span
              title={`Active local daemon: ${session.apiBaseUrl}`}
              className="font-mono-data hidden items-center rounded-md border border-[#e4e4e7] bg-[#f6f6f7] px-2 py-[2px] text-[11px] text-[#52525b] lg:inline-flex"
            >
              {session.apiBaseUrl}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span
              title={`Hardware profile: ${profileId}`}
              className="font-mono-data hidden items-center gap-1.5 rounded-full border border-[#e4e4e7] bg-[#f6f6f7] px-2.5 py-[3px] text-[10.5px] font-medium text-[#27272a] sm:inline-flex"
            >
              <CpuIcon className="h-3 w-3 text-[#71717a]" />
              <span>{profileId}</span>
            </span>
            <EgressBadge status={networkStatus} compact />
          </div>
        </header>

        <main
          id="main-content"
          className="mx-auto w-full max-w-[1320px] flex-1 px-5 py-6 md:px-8 md:py-7"
        >
          {children}
        </main>
      </div>
    </div>
  );
}
