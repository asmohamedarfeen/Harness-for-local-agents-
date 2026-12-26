import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type UIEvent,
} from "react";
import { Badge } from "../components/Badge";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  FileTextIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  SparkIcon,
  UndoIcon,
} from "../components/Icons";
import {
  browseFolders,
  clearWorkspace,
  getWorkspace,
  getWorkspaceTree,
  pickWorkspaceFolder,
  readWorkspaceFile,
  searchWorkspace,
  setWorkspace,
  undoWorkspace,
  writeWorkspaceFile,
} from "../services/api";
import type {
  BrowseFolderEntry,
  Session,
  WorkspaceInfo,
  WorkspaceSearchMatch,
  WorkspaceTreeEntry,
} from "../types/api";

export interface WorkspacePageProps {
  session: Session;
  compact?: boolean;
  initialShowPathInput?: boolean;
  initialError?: string | null;
  onClose?: () => void;
  onWorkspaceChange?: (info: WorkspaceInfo) => void;
  onAskWorkbench?: (prompt: string) => void;
}

type SidebarTab = "files" | "search";

interface StatusNotice {
  tone: "success" | "error" | "info";
  text: string;
}

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

function pathDepth(relPath: string): number {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return 0;
  return normalized.split("/").length - 1;
}

function sortEntries(entries: WorkspaceTreeEntry[]): WorkspaceTreeEntry[] {
  return [...entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function FolderIcon({ open, className = "w-3.5 h-3.5" }: { open?: boolean; className?: string }) {
  return (
    <svg
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
    >
      {open ? (
        <path d="M3 8.5A2 2 0 0 1 5 6.5h4l2 2h8a2 2 0 0 1 2 2v1M3 10.5l1.6 7A2 2 0 0 0 6.55 19h11.1a2 2 0 0 0 1.95-1.55L21 10.5H3z" />
      ) : (
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
      )}
    </svg>
  );
}

export function WorkspacePage({
  session,
  compact = false,
  initialShowPathInput = false,
  initialError = null,
  onClose,
  onWorkspaceChange,
  onAskWorkbench,
}: WorkspacePageProps) {
  const [info, setInfo] = useState<WorkspaceInfo>({
    root: null,
    name: null,
    can_undo_count: 0,
  });
  const [folderInput, setFolderInput] = useState("");
  const [showPathInput, setShowPathInput] = useState(initialShowPathInput);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [busyWorkspace, setBusyWorkspace] = useState(false);

  // In-app folder browser state (fallback & direct browser navigation)
  const [browseCurrent, setBrowseCurrent] = useState<string | null>(null);
  const [browseParent, setBrowseParent] = useState<string | null>(null);
  const [browseDirs, setBrowseDirs] = useState<BrowseFolderEntry[]>([]);
  const [browsingFolders, setBrowsingFolders] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);

  // Guard async responses against stale state / unmounted component
  const mountedRef = useRef(true);
  const fileReqIdRef = useRef(0);
  const treeReqIdRef = useRef(0);
  const pathInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Sidebar state
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>("files");
  const [dirEntries, setDirEntries] = useState<Record<string, WorkspaceTreeEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});

  // New file inline prompt
  const [creatingFile, setCreatingFile] = useState(false);
  const [newFilePath, setNewFilePath] = useState("");
  const newFileInputRef = useRef<HTMLInputElement>(null);

  // Search state
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<WorkspaceSearchMatch[] | null>(null);

  // Editor state
  const [activePath, setActivePath] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [language, setLanguage] = useState("text");
  const [sizeBytes, setSizeBytes] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [hasBackup, setHasBackup] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [undoing, setUndoing] = useState(false);

  // Notifications
  const [notice, setNotice] = useState<StatusNotice | null>(
    initialError ? { tone: "error", text: initialError } : null,
  );
  const noticeTimerRef = useRef<number | null>(null);

  // Editor refs for scroll sync
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  const isDirty = activePath !== null && content !== savedContent;
  const hasRoot = Boolean(info.root);

  const showNotice = useCallback((tone: StatusNotice["tone"], text: string) => {
    if (!mountedRef.current) return;
    setNotice({ tone, text });
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    if (tone !== "error") {
      noticeTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setNotice(null);
        noticeTimerRef.current = null;
      }, 3200);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const updateWorkspaceInfo = useCallback(
    (next: WorkspaceInfo) => {
      setInfo(next);
      onWorkspaceChange?.(next);
    },
    [onWorkspaceChange],
  );

  const loadDirectory = useCallback(
    async (dir = "") => {
      const reqId = ++treeReqIdRef.current;
      if (mountedRef.current) {
        setLoadingDirs((prev) => ({ ...prev, [dir]: true }));
      }
      try {
        const res = await getWorkspaceTree(dir, 1, session.token);
        if (!mountedRef.current) return;
        if (dir === "" && reqId !== treeReqIdRef.current) return;
        setDirEntries((prev) => ({
          ...prev,
          [dir]: sortEntries(Array.isArray(res.entries) ? res.entries : []),
        }));
      } catch (err) {
        if (!mountedRef.current) return;
        showNotice("error", err instanceof Error ? err.message : "Failed to load folder tree.");
      } finally {
        if (mountedRef.current) {
          setLoadingDirs((prev) => ({ ...prev, [dir]: false }));
        }
      }
    },
    [session.token, showNotice],
  );

  const resetEditorState = useCallback(() => {
    fileReqIdRef.current += 1;
    setDirEntries({});
    setExpandedDirs({});
    setSearchResults(null);
    setActivePath(null);
    setContent("");
    setSavedContent("");
    setTruncated(false);
    setHasBackup(false);
  }, []);

  const refreshWorkspace = useCallback(async () => {
    try {
      const next = await getWorkspace(session.token);
      if (!mountedRef.current) return;
      updateWorkspaceInfo(next);
      if (next.root) {
        setFolderInput(next.root);
        await loadDirectory("");
      } else {
        setDirEntries({});
        setExpandedDirs({});
      }
    } catch (err) {
      if (!mountedRef.current) return;
      showNotice("error", err instanceof Error ? err.message : "Failed to load workspace status.");
    }
  }, [session.token, updateWorkspaceInfo, loadDirectory, showNotice]);

  useEffect(() => {
    void refreshWorkspace();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.token]);

  useEffect(() => {
    if (creatingFile) {
      newFileInputRef.current?.focus();
    }
  }, [creatingFile]);

  useEffect(() => {
    if (showPathInput) {
      pathInputRef.current?.focus();
    }
  }, [showPathInput]);

  const loadBrowseFolders = useCallback(
    async (targetPath?: string) => {
      setBrowsingFolders(true);
      setBrowseError(null);
      try {
        const res = await browseFolders(targetPath, session.token);
        if (!mountedRef.current) return;
        setBrowseCurrent(res.current);
        setBrowseParent(res.parent);
        setBrowseDirs(Array.isArray(res.dirs) ? res.dirs : []);
        if (res.current) {
          setFolderInput(res.current);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setBrowseError(err instanceof Error ? err.message : "Could not list local folders.");
      } finally {
        if (mountedRef.current) setBrowsingFolders(false);
      }
    },
    [session.token],
  );

  useEffect(() => {
    if (!hasRoot) {
      void loadBrowseFolders();
    }
  }, [hasRoot, loadBrowseFolders]);

  const openWorkspacePath = async (targetPath: string) => {
    const target = targetPath.trim();
    if (!target) {
      showNotice("error", "Enter an absolute local folder path.");
      return;
    }
    setBusyWorkspace(true);
    try {
      const next = await setWorkspace(target, session.token);
      if (!mountedRef.current) return;
      updateWorkspaceInfo(next);
      setFolderInput(next.root || target);
      setShowPathInput(false);
      resetEditorState();
      await loadDirectory("");
      showNotice("success", `Opened ${next.name || next.root}`);
    } catch (err) {
      if (!mountedRef.current) return;
      showNotice("error", err instanceof Error ? err.message : "Could not open folder.");
    } finally {
      if (mountedRef.current) setBusyWorkspace(false);
    }
  };

  const handlePickFolder = async () => {
    if (pickingFolder || busyWorkspace) return;
    setPickingFolder(true);
    try {
      const res = await pickWorkspaceFolder(session.token);
      if (!mountedRef.current) return;
      if (res.cancelled || !res.root) return;
      const next: WorkspaceInfo = {
        root: res.root,
        name: res.name,
        can_undo_count: res.can_undo_count,
      };
      updateWorkspaceInfo(next);
      setFolderInput(next.root || "");
      setShowPathInput(false);
      resetEditorState();
      await loadDirectory("");
      showNotice("success", `Opened ${next.name || next.root}`);
    } catch (err) {
      if (!mountedRef.current) return;
      setShowPathInput(true);
      showNotice(
        "error",
        err instanceof Error
          ? `${err.message} — enter a path manually.`
          : "Could not open native folder picker. Enter a path manually.",
      );
    } finally {
      if (mountedRef.current) setPickingFolder(false);
    }
  };

  const handleSetFolder = async (e?: FormEvent) => {
    e?.preventDefault();
    await openWorkspacePath(folderInput);
  };

  const handleClearWorkspace = async () => {
    setBusyWorkspace(true);
    try {
      await clearWorkspace(session.token);
      if (!mountedRef.current) return;
      updateWorkspaceInfo({ root: null, name: null, can_undo_count: 0 });
      setFolderInput("");
      resetEditorState();
      showNotice("info", "Workspace cleared.");
    } catch (err) {
      if (!mountedRef.current) return;
      showNotice("error", err instanceof Error ? err.message : "Failed to clear workspace.");
    } finally {
      if (mountedRef.current) setBusyWorkspace(false);
    }
  };

  const handleRefreshAll = async () => {
    setBusyWorkspace(true);
    try {
      const next = await getWorkspace(session.token);
      if (!mountedRef.current) return;
      updateWorkspaceInfo(next);
      if (next.root) {
        const openDirs = Object.keys(expandedDirs).filter((k) => expandedDirs[k]);
        await Promise.all([loadDirectory(""), ...openDirs.map((d) => loadDirectory(d))]);
        showNotice("info", "Workspace refreshed.");
      }
    } catch (err) {
      if (!mountedRef.current) return;
      showNotice("error", err instanceof Error ? err.message : "Failed to refresh workspace.");
    } finally {
      if (mountedRef.current) setBusyWorkspace(false);
    }
  };

  const openFile = useCallback(
    async (relPath: string) => {
      if (activePath && relPath !== activePath && content !== savedContent) {
        const proceed = window.confirm(
          `Discard unsaved changes to "${activePath}"?`,
        );
        if (!proceed) return;
      }
      const reqId = ++fileReqIdRef.current;
      setLoadingFile(true);
      try {
        const res = await readWorkspaceFile(relPath, session.token);
        if (!mountedRef.current || reqId !== fileReqIdRef.current) return;
        setActivePath(res.path);
        setContent(res.content);
        setSavedContent(res.content);
        setLanguage(res.language || "text");
        setSizeBytes(res.size_bytes ?? res.content.length);
        setTruncated(Boolean(res.truncated));
        setHasBackup(Boolean(res.has_backup));
        if (gutterRef.current) gutterRef.current.scrollTop = 0;
        if (textareaRef.current) {
          textareaRef.current.scrollTop = 0;
          textareaRef.current.scrollLeft = 0;
        }
      } catch (err) {
        if (!mountedRef.current || reqId !== fileReqIdRef.current) return;
        showNotice("error", err instanceof Error ? err.message : `Could not open ${relPath}`);
      } finally {
        if (mountedRef.current && reqId === fileReqIdRef.current) {
          setLoadingFile(false);
        }
      }
    },
    [activePath, content, savedContent, session.token, showNotice],
  );

  const toggleDir = async (relPath: string) => {
    const nextOpen = !expandedDirs[relPath];
    setExpandedDirs((prev) => ({ ...prev, [relPath]: nextOpen }));
    if (nextOpen && !dirEntries[relPath]) {
      await loadDirectory(relPath);
    }
  };

  const handleSave = useCallback(async () => {
    if (!activePath || saving) return;
    if (truncated) {
      showNotice("error", "Cannot overwrite a truncated file preview.");
      return;
    }
    setSaving(true);
    try {
      const res = await writeWorkspaceFile(activePath, content, session.token);
      if (!mountedRef.current) return;
      setSavedContent(content);
      setSizeBytes(res.size_bytes);
      setHasBackup(Boolean(res.has_backup));
      const updated = await getWorkspace(session.token);
      if (!mountedRef.current) return;
      updateWorkspaceInfo(updated);
      showNotice(
        "success",
        `Saved ${res.path} (${formatBytes(res.size_bytes)})${res.backed_up ? " · backup created" : ""}`,
      );
    } catch (err) {
      if (!mountedRef.current) return;
      showNotice("error", err instanceof Error ? err.message : "Failed to save file.");
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [activePath, content, saving, truncated, session.token, updateWorkspaceInfo, showNotice]);

  const handleCreateFile = async (e: FormEvent) => {
    e.preventDefault();
    const rel = newFilePath.trim().replace(/^[/\\]+/, "");
    if (!rel) return;
    try {
      await writeWorkspaceFile(rel, "", session.token);
      if (!mountedRef.current) return;
      setNewFilePath("");
      setCreatingFile(false);
      await loadDirectory("");
      const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      if (parent) {
        setExpandedDirs((prev) => ({ ...prev, [parent]: true }));
        await loadDirectory(parent);
      }
      await openFile(rel);
      const updated = await getWorkspace(session.token);
      if (!mountedRef.current) return;
      updateWorkspaceInfo(updated);
      showNotice("success", `Created ${rel}`);
    } catch (err) {
      if (!mountedRef.current) return;
      showNotice("error", err instanceof Error ? err.message : "Could not create file.");
    }
  };

  const handleUndo = async (targetPath?: string) => {
    if (undoing) return;
    setUndoing(true);
    try {
      const res = await undoWorkspace(targetPath, session.token);
      if (!mountedRef.current) return;
      const updated = await getWorkspace(session.token);
      if (!mountedRef.current) return;
      updateWorkspaceInfo(updated);
      if (res.restored && res.path) {
        showNotice("success", `Restored previous version of ${res.path}`);
        await loadDirectory("");
        if (activePath === res.path || !activePath) {
          await openFile(res.path);
        }
      } else {
        showNotice("info", "No backup available to restore.");
      }
    } catch (err) {
      if (!mountedRef.current) return;
      showNotice("error", err instanceof Error ? err.message : "Undo failed.");
    } finally {
      if (mountedRef.current) setUndoing(false);
    }
  };

  const handleSearch = async (e?: FormEvent) => {
    e?.preventDefault();
    const q = searchQuery.trim();
    if (!q || !hasRoot) return;
    setSearching(true);
    try {
      const res = await searchWorkspace(q, undefined, session.token);
      if (!mountedRef.current) return;
      setSearchResults(Array.isArray(res.matches) ? res.matches : []);
    } catch (err) {
      if (!mountedRef.current) return;
      showNotice("error", err instanceof Error ? err.message : "Search failed.");
    } finally {
      if (mountedRef.current) setSearching(false);
    }
  };

  // Global Ctrl+S / Cmd+S shortcut while on WorkspacePage
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (activePath && !truncated && content !== savedContent) {
          void handleSave();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave, activePath, truncated, content, savedContent]);

  const handleEditorScroll = (e: UIEvent<HTMLTextAreaElement>) => {
    if (gutterRef.current) {
      gutterRef.current.scrollTop = e.currentTarget.scrollTop;
    }
  };

  const handleEditorKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = `${content.slice(0, start)}  ${content.slice(end)}`;
      setContent(next);
      window.requestAnimationFrame(() => {
        el.selectionStart = el.selectionEnd = start + 2;
      });
    }
  };

  const lineCount = useMemo(() => {
    if (!content) return 1;
    let count = 1;
    for (let i = 0; i < content.length; i += 1) {
      if (content.charCodeAt(i) === 10) count += 1;
    }
    return count;
  }, [content]);

  const flattenedTree = useMemo(() => {
    const rows: Array<{ entry: WorkspaceTreeEntry; depth: number }> = [];
    const seen = new Set<string>();

    const visit = (dir: string, depth: number) => {
      const list = dirEntries[dir] ?? [];
      for (const entry of list) {
        if (seen.has(entry.path)) continue;
        seen.add(entry.path);
        const entryDepth = dir ? depth : pathDepth(entry.path);
        rows.push({ entry, depth: entryDepth });
        if (entry.kind === "dir" && expandedDirs[entry.path]) {
          visit(entry.path, entryDepth + 1);
        }
      }
    };

    visit("", 0);
    return rows;
  }, [dirEntries, expandedDirs]);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-[#fafafa] text-[#09090b]">
      {/* Top Folder Bar */}
      <header
        className={`flex shrink-0 flex-wrap items-center gap-2 border-b border-[#e4e4e7] bg-white ${
          compact ? "px-3 py-2" : "px-4 py-2.5"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={() => void handlePickFolder()}
            disabled={pickingFolder || busyWorkspace}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[#09090b] px-3 text-[12px] font-medium text-white transition hover:bg-[#27272a] disabled:cursor-not-allowed disabled:opacity-60"
          >
            <FolderIcon className="h-3.5 w-3.5" />
            <span>{pickingFolder ? "Opening…" : "Open Folder"}</span>
          </button>

          {hasRoot && (
            <span
              title={info.root || ""}
              className="hidden min-w-0 truncate font-mono text-[12px] font-medium text-[#09090b] sm:inline"
            >
              {info.name || info.root}
            </span>
          )}

          {hasRoot ? (
            <Badge tone="green" dot title={`Active root: ${info.root}`}>
              Auto R/W
            </Badge>
          ) : (
            <Badge tone="neutral" dot>
              No folder
            </Badge>
          )}

          <button
            type="button"
            onClick={() => setShowPathInput((v) => !v)}
            className="shrink-0 rounded px-1.5 py-1 text-[11.5px] font-medium text-[#71717a] transition hover:bg-[#f4f4f5] hover:text-[#09090b]"
          >
            {showPathInput ? "Hide path" : "Enter path"}
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {info.can_undo_count > 0 && (
            <button
              type="button"
              onClick={() => void handleUndo(undefined)}
              disabled={undoing}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[#e4e4e7] bg-white px-2.5 text-[12px] font-medium text-[#09090b] transition hover:bg-[#f4f4f5] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <UndoIcon className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Undo Last</span>
              <span className="rounded bg-[#f4f4f5] px-1.5 py-0.5 font-mono text-[10.5px] text-[#52525b]">
                {info.can_undo_count}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            disabled={busyWorkspace || !hasRoot}
            title="Refresh workspace tree"
            aria-label="Refresh workspace tree"
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[#e4e4e7] bg-white px-2 text-[12px] font-medium text-[#52525b] transition hover:bg-[#f4f4f5] hover:text-[#09090b] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RefreshIcon className={`h-3.5 w-3.5 ${busyWorkspace ? "animate-spin" : ""}`} />
            {!compact && <span className="hidden sm:inline">Refresh</span>}
          </button>

          <button
            type="button"
            onClick={() => void handleClearWorkspace()}
            disabled={busyWorkspace || !hasRoot}
            className="inline-flex h-8 items-center rounded-md px-2 text-[12px] font-medium text-[#52525b] transition hover:bg-[#f4f4f5] hover:text-[#09090b] disabled:cursor-not-allowed disabled:opacity-40"
          >
            Clear
          </button>

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close workspace drawer"
              title="Close (Esc)"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[#e4e4e7] bg-white text-[#52525b] transition hover:bg-[#f4f4f5] hover:text-[#09090b]"
            >
              <CloseIcon className="h-4 w-4" />
            </button>
          )}
        </div>
      </header>

      {/* Toggleable Inline Path Fallback Input */}
      {showPathInput && (
        <form
          onSubmit={(e) => void handleSetFolder(e)}
          className="flex shrink-0 items-center gap-2 border-b border-[#e4e4e7] bg-[#fafafa] px-3 py-2"
        >
          <input
            ref={pathInputRef}
            type="text"
            value={folderInput}
            onChange={(e) => setFolderInput(e.target.value)}
            placeholder="D:\project or /Users/.../project"
            aria-label="Workspace folder path"
            className="h-8 min-w-0 flex-1 rounded-md border border-[#e4e4e7] bg-white px-2.5 font-mono text-[12px] text-[#09090b] placeholder:text-[#a1a1aa] focus:border-[#09090b] focus:outline-none"
          />
          <button
            type="submit"
            disabled={busyWorkspace || !folderInput.trim()}
            className="inline-flex h-8 shrink-0 items-center rounded-md bg-[#09090b] px-3 text-[12px] font-medium text-white transition hover:bg-[#27272a] disabled:cursor-not-allowed disabled:opacity-50"
          >
            Set Path
          </button>
        </form>
      )}

      {/* Dismissible Inline Error Bar */}
      {notice?.tone === "error" && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[#fecaca] bg-[#fef2f2] px-3 py-1.5 text-[12px] text-[#991b1b]"
        >
          <span className="min-w-0 truncate">{notice.text}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setNotice(null)}
            className="shrink-0 rounded p-0.5 text-[#991b1b] hover:bg-[#fecaca]/60"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Split Body */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
        {/* Left Sidebar */}
        <aside
          className={`flex w-full shrink-0 flex-col border-b border-[#e4e4e7] bg-white md:max-h-none md:border-r md:border-b-0 ${
            compact ? "max-h-56 md:w-60" : "max-h-64 md:w-72"
          }`}
        >
          {/* Tabs */}
          <div className="flex shrink-0 border-b border-[#e4e4e7] px-2 pt-2">
            <button
              type="button"
              onClick={() => setSidebarTab("files")}
              className={`-mb-px flex-1 border-b-2 px-3 py-1.5 text-[12px] font-medium transition ${
                sidebarTab === "files"
                  ? "border-[#09090b] text-[#09090b]"
                  : "border-transparent text-[#71717a] hover:text-[#09090b]"
              }`}
            >
              Files
            </button>
            <button
              type="button"
              onClick={() => setSidebarTab("search")}
              className={`-mb-px flex-1 border-b-2 px-3 py-1.5 text-[12px] font-medium transition ${
                sidebarTab === "search"
                  ? "border-[#09090b] text-[#09090b]"
                  : "border-transparent text-[#71717a] hover:text-[#09090b]"
              }`}
            >
              Search
            </button>
          </div>

          {sidebarTab === "files" ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex shrink-0 items-center justify-between border-b border-[#f4f4f5] px-3 py-2">
                <span className="truncate font-mono text-[11px] font-medium text-[#52525b]" title={info.root || ""}>
                  {info.name || (hasRoot ? info.root : "No workspace")}
                </span>
                <button
                  type="button"
                  disabled={!hasRoot}
                  onClick={() => setCreatingFile((v) => !v)}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-[11px] font-medium text-[#52525b] transition hover:bg-[#f4f4f5] hover:text-[#09090b] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <PlusIcon className="h-3 w-3" />
                  New File
                </button>
              </div>

              {creatingFile && (
                <form
                  onSubmit={(e) => void handleCreateFile(e)}
                  className="flex shrink-0 items-center gap-1.5 border-b border-[#e4e4e7] bg-[#fafafa] px-2.5 py-2"
                >
                  <input
                    ref={newFileInputRef}
                    type="text"
                    value={newFilePath}
                    onChange={(e) => setNewFilePath(e.target.value)}
                    placeholder="path/to/file.ts"
                    className="h-7 min-w-0 flex-1 rounded border border-[#e4e4e7] bg-white px-2 font-mono text-[11.5px] text-[#09090b] placeholder:text-[#a1a1aa] focus:border-[#09090b] focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="inline-flex h-7 items-center rounded bg-[#09090b] px-2 text-[11px] font-medium text-white hover:bg-[#27272a]"
                  >
                    Create
                  </button>
                  <button
                    type="button"
                    aria-label="Cancel new file"
                    onClick={() => {
                      setCreatingFile(false);
                      setNewFilePath("");
                    }}
                    className="inline-flex h-7 w-7 items-center justify-center rounded text-[#71717a] hover:bg-[#e4e4e7] hover:text-[#09090b]"
                  >
                    <CloseIcon className="h-3.5 w-3.5" />
                  </button>
                </form>
              )}

              <div className="min-h-0 flex-1 overflow-y-auto py-1">
                {!hasRoot ? (
                  <p className="px-3 py-6 text-center text-[12px] text-[#71717a]">
                    Set a folder path above to browse files.
                  </p>
                ) : loadingDirs[""] && flattenedTree.length === 0 ? (
                  <p className="px-3 py-6 text-center text-[12px] text-[#71717a]">
                    Loading files...
                  </p>
                ) : flattenedTree.length === 0 ? (
                  <p className="px-3 py-6 text-center text-[12px] text-[#71717a]">
                    Folder is empty.
                  </p>
                ) : (
                  <ul className="space-y-0.5 px-1">
                    {flattenedTree.map(({ entry, depth }) => {
                      const isDir = entry.kind === "dir";
                      const isOpen = Boolean(expandedDirs[entry.path]);
                      const isActive = !isDir && activePath === entry.path;
                      return (
                        <li key={entry.path}>
                          <button
                            type="button"
                            onClick={() => (isDir ? void toggleDir(entry.path) : void openFile(entry.path))}
                            style={{ paddingLeft: `${10 + depth * 14}px` }}
                            className={`flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-[12px] transition ${
                              isActive
                                ? "bg-[#f4f4f5] font-medium text-[#09090b]"
                                : "text-[#52525b] hover:bg-[#f4f4f5]/70 hover:text-[#09090b]"
                            }`}
                          >
                            {isDir ? (
                              <>
                                <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[#a1a1aa]">
                                  {isOpen ? (
                                    <ChevronDownIcon className="h-3 w-3" />
                                  ) : (
                                    <ChevronRightIcon className="h-3 w-3" />
                                  )}
                                </span>
                                <FolderIcon open={isOpen} className="h-3.5 w-3.5 shrink-0 text-[#71717a]" />
                              </>
                            ) : (
                              <>
                                <span className="w-3.5 shrink-0" aria-hidden="true" />
                                <FileTextIcon className="h-3.5 w-3.5 shrink-0 text-[#71717a]" />
                              </>
                            )}
                            <span className="truncate font-mono text-[11.5px]">{entry.name}</span>
                            {isDir && loadingDirs[entry.path] && (
                              <span className="ml-auto text-[10px] text-[#a1a1aa]">...</span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              <form
                onSubmit={(e) => void handleSearch(e)}
                className="flex shrink-0 items-center gap-1.5 border-b border-[#e4e4e7] p-2.5"
              >
                <div className="relative flex-1">
                  <SearchIcon className="pointer-events-none absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2 text-[#a1a1aa]" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search text..."
                    disabled={!hasRoot}
                    className="h-8 w-full rounded-md border border-[#e4e4e7] bg-[#fafafa] pr-2 pl-7 text-[12px] text-[#09090b] placeholder:text-[#a1a1aa] focus:border-[#09090b] focus:bg-white focus:outline-none disabled:opacity-50"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!hasRoot || searching || !searchQuery.trim()}
                  className="inline-flex h-8 shrink-0 items-center rounded-md bg-[#09090b] px-2.5 text-[12px] font-medium text-white transition hover:bg-[#27272a] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {searching ? "..." : "Go"}
                </button>
              </form>

              <div className="min-h-0 flex-1 overflow-y-auto py-1">
                {!hasRoot ? (
                  <p className="px-3 py-6 text-center text-[12px] text-[#71717a]">
                    Set a folder path above to search files.
                  </p>
                ) : searchResults === null ? (
                  <p className="px-3 py-6 text-center text-[12px] text-[#71717a]">
                    Enter a keyword and press Go.
                  </p>
                ) : searchResults.length === 0 ? (
                  <p className="px-3 py-6 text-center text-[12px] text-[#71717a]">
                    No matches found.
                  </p>
                ) : (
                  <ul className="divide-y divide-[#f4f4f5]">
                    {searchResults.map((match, idx) => (
                      <li key={`${match.path}:${match.line}:${idx}`}>
                        <button
                          type="button"
                          onClick={() => void openFile(match.path)}
                          className="flex w-full flex-col gap-0.5 px-3 py-2 text-left transition hover:bg-[#f4f4f5]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-mono text-[11px] font-medium text-[#09090b]">
                              {match.path}
                            </span>
                            <span className="shrink-0 rounded bg-[#f4f4f5] px-1.5 py-0.5 font-mono text-[10px] text-[#52525b]">
                              :{match.line}
                            </span>
                          </div>
                          <span className="truncate font-mono text-[11px] text-[#71717a]">
                            {match.text}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </aside>

        {/* Right Editor Pane */}
        <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-white">
          {/* Editor Header */}
          {activePath && (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[#e4e4e7] bg-[#fafafa] px-4 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-mono text-[12.5px] font-medium text-[#09090b]">
                  {activePath}
                </span>
                <Badge tone="neutral" size="sm">
                  {language}
                </Badge>
                <span className="hidden font-mono text-[11px] text-[#71717a] sm:inline">
                  {formatBytes(sizeBytes)}
                </span>
                {isDirty && (
                  <Badge tone="yellow" size="sm" dot>
                    Unsaved
                  </Badge>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {onAskWorkbench && (
                  <button
                    type="button"
                    onClick={() => onAskWorkbench(`Inspect and help with ${activePath}`)}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[#e4e4e7] bg-white px-2.5 text-[11.5px] font-medium text-[#52525b] transition hover:bg-[#f4f4f5] hover:text-[#09090b]"
                  >
                    <SparkIcon className="h-3.5 w-3.5" />
                    Ask Agent
                  </button>
                )}

                {hasBackup && (
                  <button
                    type="button"
                    onClick={() => void handleUndo(activePath)}
                    disabled={undoing}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[#e4e4e7] bg-white px-2.5 text-[11.5px] font-medium text-[#52525b] transition hover:bg-[#f4f4f5] hover:text-[#09090b] disabled:opacity-50"
                  >
                    <UndoIcon className="h-3.5 w-3.5" />
                    Undo
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={saving || truncated || !isDirty}
                  title="Save file (Ctrl+S / Cmd+S)"
                  className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[#16a34a] px-3 text-[11.5px] font-medium text-white transition hover:bg-[#15803d] disabled:cursor-not-allowed disabled:bg-[#e4e4e7] disabled:text-[#71717a]"
                >
                  <CheckIcon className="h-3.5 w-3.5" />
                  {saving ? "Saving..." : "Save"}
                </button>
              </div>
            </div>
          )}

          {/* Truncated Warning Banner */}
          {activePath && truncated && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[#fde68a] bg-[#fffbeb] px-4 py-2 text-[12px] text-[#92400e]">
              <span>
                This file preview is truncated due to size limits. Saving is disabled to prevent accidental data loss.
              </span>
            </div>
          )}

          {/* Editor Surface or Empty States */}
          {!hasRoot ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-6">
              <div className="w-full max-w-lg rounded-xl border border-[#e4e4e7] bg-[#fafafa] p-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#e4e4e7] bg-white text-[#52525b]">
                      <FolderIcon className="h-5 w-5" />
                    </div>
                    <div>
                      <h2 className="text-[14px] font-semibold text-[#09090b]">
                        Open a Workspace Folder
                      </h2>
                      <p className="text-[12px] text-[#71717a]">
                        Use the native picker, enter a path, or browse local folders below.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handlePickFolder()}
                    disabled={pickingFolder || busyWorkspace}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[#09090b] px-3 text-[12px] font-medium text-white transition hover:bg-[#27272a] disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <FolderIcon className="h-3.5 w-3.5" />
                    <span>{pickingFolder ? "Opening…" : "Native Picker"}</span>
                  </button>
                </div>

                {/* In-app Local Folder Browser */}
                <div className="mt-4 overflow-hidden rounded-lg border border-[#e4e4e7] bg-white">
                  <div className="flex items-center justify-between gap-2 border-b border-[#e4e4e7] bg-[#fafafa] px-3 py-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {browseCurrent && (
                        <button
                          type="button"
                          onClick={() => void loadBrowseFolders(browseParent ?? undefined)}
                          disabled={browsingFolders}
                          className="inline-flex h-6 shrink-0 items-center rounded border border-[#e4e4e7] bg-white px-2 text-[11px] font-medium text-[#52525b] hover:bg-[#f4f4f5] hover:text-[#09090b]"
                        >
                          {browseParent ? "↑ Up" : "Roots"}
                        </button>
                      )}
                      <span
                        title={browseCurrent || "Quick Locations & Drives"}
                        className="truncate font-mono text-[11.5px] text-[#52525b]"
                      >
                        {browseCurrent || "Quick Locations & Drives"}
                      </span>
                    </div>
                    {browseCurrent && (
                      <button
                        type="button"
                        disabled={busyWorkspace}
                        onClick={() => void openWorkspacePath(browseCurrent)}
                        className="inline-flex h-6 shrink-0 items-center rounded bg-[#09090b] px-2.5 text-[11px] font-medium text-white hover:bg-[#27272a] disabled:opacity-50"
                      >
                        Open This Folder
                      </button>
                    )}
                  </div>

                  {browseError ? (
                    <div className="px-3 py-3 text-[12px] text-[#991b1b]">{browseError}</div>
                  ) : browsingFolders && browseDirs.length === 0 ? (
                    <div className="px-3 py-4 text-center text-[12px] text-[#71717a]">
                      Loading folders…
                    </div>
                  ) : browseDirs.length === 0 ? (
                    <div className="px-3 py-4 text-center text-[12px] text-[#71717a]">
                      No subfolders here.
                    </div>
                  ) : (
                    <ul className="max-h-56 divide-y divide-[#f4f4f5] overflow-y-auto">
                      {browseDirs.map((dir) => (
                        <li key={dir.path} className="flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-[#fafafa]">
                          <button
                            type="button"
                            onClick={() => void loadBrowseFolders(dir.path)}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left text-[12px] text-[#09090b]"
                          >
                            <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[#71717a]" />
                            <span className="truncate font-medium">{dir.name}</span>
                          </button>
                          <button
                            type="button"
                            disabled={busyWorkspace}
                            onClick={() => void openWorkspacePath(dir.path)}
                            className="shrink-0 rounded border border-[#e4e4e7] bg-white px-2 py-0.5 text-[11px] font-medium text-[#52525b] hover:bg-[#09090b] hover:text-white"
                          >
                            Open
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {!showPathInput && (
                  <div className="mt-3 flex justify-end">
                    <button
                      type="button"
                      onClick={() => setShowPathInput(true)}
                      className="text-[11.5px] font-medium text-[#71717a] hover:text-[#09090b]"
                    >
                      Or enter path manually
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : loadingFile ? (
            <div className="flex flex-1 items-center justify-center text-[12.5px] text-[#71717a]">
              Opening file...
            </div>
          ) : !activePath ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-[#e4e4e7] bg-[#f4f4f5] text-[#52525b]">
                <FileTextIcon className="h-5 w-5" />
              </div>
              <h2 className="text-[14px] font-semibold text-[#09090b]">Select a file to edit</h2>
              <p className="mt-1 max-w-sm text-[12.5px] text-[#71717a]">
                Choose a file from the left tree, search across the workspace, or click{" "}
                <span className="font-medium text-[#09090b]">+ New File</span> to create one.
              </p>
            </div>
          ) : (
            <div className="relative flex min-h-0 flex-1 overflow-hidden bg-white">
              {/* Line Number Gutter */}
              <div
                ref={gutterRef}
                aria-hidden="true"
                className="w-12 shrink-0 select-none overflow-hidden border-r border-[#e4e4e7] bg-[#fafafa] py-3 pr-2.5 text-right font-mono text-[13px] leading-[1.6] text-[#a1a1aa]"
              >
                {Array.from({ length: lineCount }, (_, i) => (
                  <div key={i + 1}>{i + 1}</div>
                ))}
              </div>

              {/* Code Textarea */}
              <textarea
                ref={textareaRef}
                value={content}
                onChange={(e) => setContent(e.target.value)}
                onScroll={handleEditorScroll}
                onKeyDown={handleEditorKeyDown}
                spellCheck={false}
                wrap="off"
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                aria-label={`Editor for ${activePath}`}
                className="min-h-0 min-w-0 flex-1 resize-none overflow-auto bg-white px-4 py-3 font-mono text-[13px] leading-[1.6] text-[#09090b] focus:outline-none"
              />
            </div>
          )}

          {/* Status / Toast Bar (success/info; errors render under header) */}
          {notice && notice.tone !== "error" && (
            <div
              role="status"
              className={`flex shrink-0 items-center justify-between gap-2 border-t px-4 py-1.5 text-[12px] ${
                notice.tone === "success"
                  ? "border-[#bbf7d0] bg-[#f0fdf4] text-[#166534]"
                  : "border-[#e4e4e7] bg-[#fafafa] text-[#52525b]"
              }`}
            >
              <span className="truncate">{notice.text}</span>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => setNotice(null)}
                className="shrink-0 opacity-70 hover:opacity-100"
              >
                <CloseIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
