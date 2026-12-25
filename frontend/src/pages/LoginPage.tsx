import { useEffect, useState, type FormEvent } from "react";
import { Badge } from "../components/Badge";
import { MarkIcon } from "../components/Icons";
import {
  getApiBaseUrl,
  getHealth,
  isLoopbackOrPrivateUrl,
  login,
  setApiBaseUrl,
} from "../services/api";
import type { Session, UserRole } from "../types/api";

interface LoginPageProps {
  onLogin: (session: Session) => void;
}

const ROLE_OPTIONS: Array<{
  value: UserRole;
  title: string;
  desc: string;
}> = [
  {
    value: "engineer",
    title: "Engineer",
    desc: "Run tasks & specialist workers",
  },
  {
    value: "admin",
    title: "Admin",
    desc: "Full access & audit chain",
  },
  {
    value: "reviewer",
    title: "Reviewer",
    desc: "Read-only & audit verification",
  },
];

export function LoginPage({ onLogin }: LoginPageProps) {
  const [username, setUsername] = useState("operator");
  const [role, setRole] = useState<UserRole>("admin");
  const [apiUrl, setApiUrl] = useState(getApiBaseUrl());
  const [daemonOk, setDaemonOk] = useState<boolean | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const trimmed = apiUrl.trim();
    if (!isLoopbackOrPrivateUrl(trimmed)) {
      setDaemonOk(false);
      return;
    }
    setApiBaseUrl(trimmed);
    getHealth()
      .then((res) => {
        if (active) setDaemonOk(res.status === "ok");
      })
      .catch(() => {
        if (active) setDaemonOk(false);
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

    if (!cleanUser) {
      setError("Enter an operator username to start a local session.");
      return;
    }
    if (!isLoopbackOrPrivateUrl(cleanUrl)) {
      setError("API URL must point to a loopback or private on-premise host.");
      return;
    }

    setSubmitting(true);
    try {
      setApiBaseUrl(cleanUrl);
      const data = await login(cleanUser, role);
      onLogin({
        username: data.username || cleanUser,
        role: data.role || role,
        token: data.token,
        apiBaseUrl: cleanUrl.replace(/\/+$/, ""),
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Unable to reach the local daemon.";
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-[100dvh] flex-col items-center justify-center bg-[#fbfbfa] px-5 py-12">
      <div className="animate-enter w-full max-w-[440px]">
        {/* Brand header */}
        <div className="mb-8 text-center">
          <div className="mb-4 inline-flex h-11 w-11 items-center justify-center rounded-xl border border-[#eaeaea] bg-white">
            <MarkIcon className="h-5 w-5 text-[#111111]" />
          </div>
          <div className="mb-3 flex justify-center">
            <Badge tone="green">Air-Gapped · Local Only</Badge>
          </div>
          <h1 className="font-editorial text-[34px] text-[#111111]">
            LocalCodex
          </h1>
          <p className="mt-2 text-[14px] text-[#787774]">
            Sovereign on-premise agentic workbench. Sign in to your local daemon
            session.
          </p>
        </div>

        {/* Hairline form card */}
        <form
          onSubmit={handleSubmit}
          className="surface-card space-y-5 p-7"
          noValidate
        >
          {/* Username */}
          <div className="space-y-1.5">
            <label
              htmlFor="login-username"
              className="block text-[12px] font-medium text-[#2f3437]"
            >
              Operator username
            </label>
            <input
              id="login-username"
              type="text"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="refinery.eng"
              className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] placeholder-[#9b9a97] outline-none transition-colors duration-150 focus:border-[#111111] focus:bg-white"
            />
          </div>

          {/* Role segmented selector */}
          <div className="space-y-1.5">
            <span className="block text-[12px] font-medium text-[#2f3437]">
              Access role
            </span>
            <div className="grid grid-cols-3 gap-2">
              {ROLE_OPTIONS.map((opt) => {
                const selected = role === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setRole(opt.value)}
                    className={`btn-press rounded-md border px-2.5 py-2.5 text-left ${
                      selected
                        ? "border-[#111111] bg-[#111111] text-white"
                        : "border-[#eaeaea] bg-[#fbfbfa] text-[#2f3437] hover:border-[#d8d7d2]"
                    }`}
                  >
                    <div className="text-[12px] font-medium">{opt.title}</div>
                    <div
                      className={`mt-0.5 text-[10px] leading-snug ${
                        selected ? "text-white/75" : "text-[#787774]"
                      }`}
                    >
                      {opt.desc}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* API URL */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label
                htmlFor="login-api-url"
                className="text-[12px] font-medium text-[#2f3437]"
              >
                Local daemon URL
              </label>
              <span className="flex items-center gap-1.5 text-[11px] text-[#787774]">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    daemonOk === true
                      ? "bg-[#346538]"
                      : daemonOk === false
                        ? "bg-[#9f2f2d]"
                        : "bg-[#c7c6c0]"
                  }`}
                />
                {daemonOk === true
                  ? "Connected"
                  : daemonOk === false
                    ? "Unreachable"
                    : "Checking"}
              </span>
            </div>
            <input
              id="login-api-url"
              type="url"
              spellCheck={false}
              value={apiUrl}
              onChange={(e) => setApiUrl(e.target.value)}
              className="font-mono-data w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[13px] text-[#111111] outline-none transition-colors duration-150 focus:border-[#111111] focus:bg-white"
            />
            <p className="text-[11px] text-[#9b9a97]">
              Loopback or private LAN addresses only. External hosts are blocked.
            </p>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-md border border-[#f4d4d4] bg-[#fdebeb] px-3 py-2 text-[12px] text-[#9f2f2d]"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="btn-press btn-primary w-full py-2.5 text-[13px] font-medium"
          >
            {submitting ? "Signing in..." : "Sign in to Workbench"}
          </button>
        </form>

        <p className="mt-6 text-center text-[11px] text-[#9b9a97]">
          MRPL PS 26117 · Zero-telemetry local runtime
        </p>
      </div>
    </div>
  );
}
