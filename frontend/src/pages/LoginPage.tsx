import { useEffect, useState, type FormEvent } from "react";
import { MarkIcon } from "../components/Icons";
import {
  getApiBaseUrl,
  getHealth,
  isLoopbackOrPrivateUrl,
  login,
  setApiBaseUrl,
} from "../services/api";
import type { HealthResponse, Session, UserRole } from "../types/api";

interface LoginPageProps {
  onLogin: (session: Session) => void;
}

const ROLE_OPTIONS: Array<{
  value: UserRole;
  label: string;
  hint: string;
}> = [
  { value: "engineer", label: "Engineer", hint: "run · workers" },
  { value: "admin", label: "Admin", hint: "full · audit" },
  { value: "reviewer", label: "Reviewer", hint: "read-only" },
];

export function LoginPage({ onLogin }: LoginPageProps) {
  const [username, setUsername] = useState("operator");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<UserRole>("admin");
  const [apiUrl, setApiUrl] = useState(getApiBaseUrl());
  const [daemonState, setDaemonState] = useState<
    "checking" | "connected" | "offline"
  >("checking");
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const trimmed = apiUrl.trim();
    if (!isLoopbackOrPrivateUrl(trimmed)) {
      setDaemonState("offline");
      setHealth(null);
      return;
    }
    setDaemonState("checking");
    setApiBaseUrl(trimmed);
    getHealth()
      .then((res) => {
        if (!active) return;
        if (res.status === "ok") {
          setHealth(res);
          setDaemonState("connected");
        } else {
          setHealth(null);
          setDaemonState("offline");
        }
      })
      .catch(() => {
        if (!active) return;
        setHealth(null);
        setDaemonState("offline");
      });
    return () => {
      active = false;
    };
  }, [apiUrl]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");

    const cleanUser = username.trim();
    const cleanUrl = apiUrl.trim();
    const isDevAuth = health?.dev_auth === true;
    const effectiveRole: UserRole = isDevAuth ? role : "engineer";

    if (!cleanUser) {
      setError("Enter a username.");
      return;
    }
    if (!isDevAuth && !password) {
      setError("Enter your password.");
      return;
    }
    if (!isLoopbackOrPrivateUrl(cleanUrl)) {
      setError("Daemon URL must be a loopback or private LAN address.");
      return;
    }

    setSubmitting(true);
    try {
      setApiBaseUrl(cleanUrl);
      const data = await login(cleanUser, effectiveRole, password || undefined);
      onLogin({
        username: data.username || cleanUser,
        role: data.role || effectiveRole,
        token: data.token,
        apiBaseUrl: cleanUrl.replace(/\/+$/, ""),
      });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to reach local daemon.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const isDevAuth = health?.dev_auth === true;
  const activeRole = ROLE_OPTIONS.find((opt) => opt.value === role);

  return (
    <main className="dot-grid-bg relative flex min-h-[100dvh] items-center justify-center overflow-hidden px-4 py-10 text-[#27272a]">
      {/* Subtle radial vignette fading dot matrix toward edges */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0"
        style={{
          background:
            "radial-gradient(ellipse 68% 64% at 50% 50%, transparent 25%, rgba(246, 246, 247, 0.94) 100%)",
        }}
      />

      <div className="animate-enter relative z-10 w-full max-w-[400px]">
        <div className="surface-elevated overflow-hidden">
          {/* Card header */}
          <div className="flex items-start justify-between gap-3 border-b border-[#ececef] bg-gradient-to-b from-white to-[#fafafa] px-6 py-5">
            <div className="flex items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[9px] bg-gradient-to-b from-[#232329] to-[#09090b] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_2px_6px_rgba(9,9,11,0.22)]">
                <MarkIcon className="h-[18px] w-[18px]" />
              </span>
              <div>
                <h1 className="text-[15.5px] font-semibold tracking-[-0.025em] text-[#09090b]">
                  LocalCodex
                </h1>
                <p className="text-[12px] text-[#71717a]">
                  On-premise agentic workbench
                </p>
              </div>
            </div>

            {daemonState === "connected" && health ? (
              <span
                title={`Daemon v${health.version} · ${health.profile_id}`}
                className="font-mono-data inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[#bbf7d0] bg-[#f0fdf4] px-2 py-[3px] text-[10.5px] font-medium text-[#166534] shadow-[inset_0_1px_0_rgba(255,255,255,0.7)]"
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full bg-[#166534] ring-2 ring-[#166534]/15"
                />
                <span>
                  v{health.version} · {health.profile_id}
                </span>
              </span>
            ) : (
              <span
                className={`font-mono-data inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-[3px] text-[10.5px] font-medium ${
                  daemonState === "offline"
                    ? "border-[#fecaca] bg-[#fef2f2] text-[#991b1b]"
                    : "border-[#fde68a] bg-[#fffbeb] text-[#92400e]"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${
                    daemonState === "offline"
                      ? "bg-[#991b1b]"
                      : "animate-soft-pulse bg-[#92400e]"
                  }`}
                />
                <span>{daemonState === "offline" ? "Offline" : "Probing"}</span>
              </span>
            )}
          </div>

          <form onSubmit={handleSubmit} className="space-y-4 p-6" noValidate>
            <div className="space-y-1.5">
              <label
                htmlFor="login-username"
                className="block text-[12px] font-medium text-[#27272a]"
              >
                Username
              </label>
              <input
                id="login-username"
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="operator"
                className="input-archival w-full px-3 py-2 text-[13px]"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="login-password"
                  className="block text-[12px] font-medium text-[#27272a]"
                >
                  Password
                </label>
                {isDevAuth ? (
                  <span className="font-mono-data text-[10.5px] text-[#71717a]">
                    optional in dev mode
                  </span>
                ) : (
                  <span className="font-mono-data inline-flex items-center gap-1 rounded-full border border-[#e4e4e7] bg-[#f4f4f5] px-2 py-[1px] text-[10px] font-medium text-[#52525b]">
                    Password auth enforced
                  </span>
                )}
              </div>
              <input
                id="login-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={isDevAuth ? "Optional" : "Enter password"}
                className="input-archival w-full px-3 py-2 text-[13px]"
              />
            </div>

            {isDevAuth && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-[#27272a]">
                    Role
                  </span>
                  {activeRole && (
                    <span className="font-mono-data text-[10.5px] text-[#71717a]">
                      {activeRole.hint} · passwordless dev
                    </span>
                  )}
                </div>
                <div
                  className="surface-inset grid grid-cols-3 gap-1 p-1"
                  role="radiogroup"
                  aria-label="Role"
                >
                  {ROLE_OPTIONS.map((opt) => {
                    const selected = role === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setRole(opt.value)}
                        className={`btn-press rounded-[6px] py-1.5 text-[12px] font-medium transition-all ${
                          selected
                            ? "bg-white text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.08),0_0_0_1px_rgba(9,9,11,0.05)]"
                            : "text-[#52525b] hover:text-[#09090b]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="login-api-url"
                  className="text-[12px] font-medium text-[#27272a]"
                >
                  Daemon URL
                </label>
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#52525b]">
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 rounded-full ring-2 ${
                      daemonState === "connected"
                        ? "bg-[#166534] ring-[#166534]/15"
                        : daemonState === "offline"
                          ? "bg-[#991b1b] ring-[#991b1b]/15"
                          : "animate-soft-pulse bg-[#92400e] ring-[#92400e]/15"
                    }`}
                  />
                  {daemonState === "connected"
                    ? "Connected"
                    : daemonState === "offline"
                      ? "Offline"
                      : "Checking"}
                </span>
              </div>
              <input
                id="login-api-url"
                type="url"
                spellCheck={false}
                value={apiUrl}
                onChange={(e) => setApiUrl(e.target.value)}
                className="input-archival font-mono-data w-full px-3 py-2 text-[12.5px]"
              />
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[12px] text-[#991b1b]"
              >
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="btn-press btn-primary flex w-full items-center justify-center gap-2 py-2.5 text-[13px] font-medium"
            >
              <span>{submitting ? "Signing in..." : "Sign in"}</span>
              {!submitting && (
                <kbd className="font-mono-data inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] border border-white/20 bg-white/15 px-1 text-[10px] leading-none text-white/90">
                  ↵
                </kbd>
              )}
            </button>
          </form>
        </div>

        <p className="mt-4 text-center font-mono-data text-[10.5px] tracking-[0.02em] text-[#71717a]">
          Zero telemetry · Loopback only
        </p>
      </div>
    </main>
  );
}
