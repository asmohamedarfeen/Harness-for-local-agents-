import { useEffect, useState, type FormEvent } from "react";
import { Badge } from "../components/Badge";
import {
  CheckIcon,
  CpuIcon,
  LockIcon,
  MarkIcon,
  ShieldIcon,
} from "../components/Icons";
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
    desc: "Run tasks & workers",
  },
  {
    value: "admin",
    title: "Admin",
    desc: "Full access & audit",
  },
  {
    value: "reviewer",
    title: "Reviewer",
    desc: "Read-only verification",
  },
];

const VALUE_POINTS = [
  {
    icon: ShieldIcon,
    title: "Air-gapped boundary",
    desc: "Loopback and private LAN only. Zero outbound telemetry or CDN assets.",
  },
  {
    icon: CpuIcon,
    title: "Local hardware routing",
    desc: "Adapts automatically across Apple Metal and NVIDIA CUDA inference profiles.",
  },
  {
    icon: LockIcon,
    title: "Tamper-evident ledger",
    desc: "Every prompt, tool call, and deliverable is chained with SHA-256 hashes.",
  },
];

function SovereignArchitectureDiagram() {
  return (
    <div className="drafting-grid relative overflow-hidden rounded-[12px] border border-[#e4e1d8] p-4 sm:p-5">
      <svg
        viewBox="0 0 640 248"
        className="h-auto w-full"
        role="img"
        aria-label="LocalCodex air-gapped architecture: Browser UI connects to the local Rust Daemon on port 8080, orchestrating Ollama/vLLM, GLM-OCR, SQLite RAG, and Docker Sandbox, recording into a SHA-256 Audit Chain."
      >
        {/* Outer air-gap boundary */}
        <rect
          x="10"
          y="10"
          width="620"
          height="228"
          rx="10"
          fill="rgba(255,255,255,0.45)"
          stroke="#23533a"
          strokeWidth="1.2"
          strokeDasharray="5 4"
        />
        <text
          x="24"
          y="29"
          fontSize="9.5"
          fontWeight="600"
          letterSpacing="1.1"
          fill="#23533a"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        >
          AIR-GAP BOUNDARY · NETWORK NONE · 0 EXTERNAL BYTES
        </text>
        <circle cx="608" cy="25.5" r="3.5" fill="#23533a" />

        {/* Connector: Browser UI -> Rust Daemon */}
        <line
          x1="126"
          y1="126"
          x2="168"
          y2="126"
          stroke="#3e4c59"
          strokeWidth="1.4"
          className="animate-flow-dash"
        />
        <polygon points="168,122.5 175,126 168,129.5" fill="#3e4c59" />

        {/* Connectors: Rust Daemon -> 4 Local Engines */}
        <path
          d="M 296 126 L 316 126 L 316 64 L 336 64"
          fill="none"
          stroke="#3e4c59"
          strokeWidth="1.3"
          className="animate-flow-dash"
        />
        <path
          d="M 296 126 L 316 126 L 316 105 L 336 105"
          fill="none"
          stroke="#3e4c59"
          strokeWidth="1.3"
          className="animate-flow-dash"
        />
        <path
          d="M 296 126 L 316 126 L 316 147 L 336 147"
          fill="none"
          stroke="#3e4c59"
          strokeWidth="1.3"
          className="animate-flow-dash"
        />
        <path
          d="M 296 126 L 316 126 L 316 188 L 336 188"
          fill="none"
          stroke="#3e4c59"
          strokeWidth="1.3"
          className="animate-flow-dash"
        />

        {/* Connectors: 4 Engines -> SHA-256 Audit Chain */}
        <path
          d="M 464 64 L 484 64 L 484 126 L 500 126"
          fill="none"
          stroke="#6f6b61"
          strokeWidth="1.2"
          className="animate-flow-dash"
        />
        <path
          d="M 464 105 L 484 105 L 484 126 L 500 126"
          fill="none"
          stroke="#6f6b61"
          strokeWidth="1.2"
          className="animate-flow-dash"
        />
        <path
          d="M 464 147 L 484 147 L 484 126 L 500 126"
          fill="none"
          stroke="#6f6b61"
          strokeWidth="1.2"
          className="animate-flow-dash"
        />
        <path
          d="M 464 188 L 484 188 L 484 126 L 500 126"
          fill="none"
          stroke="#6f6b61"
          strokeWidth="1.2"
          className="animate-flow-dash"
        />
        <polygon points="499,122.5 506,126 499,129.5" fill="#6f6b61" />

        {/* Node 1: Browser UI */}
        <rect
          x="26"
          y="96"
          width="100"
          height="60"
          rx="8"
          fill="#ffffff"
          stroke="#cfcbc0"
          strokeWidth="1.2"
        />
        <text
          x="76"
          y="122"
          textAnchor="middle"
          fontSize="11.5"
          fontWeight="600"
          fill="#141310"
          fontFamily="-apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif"
        >
          Browser UI
        </text>
        <text
          x="76"
          y="139"
          textAnchor="middle"
          fontSize="9.5"
          fill="#5c5950"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        >
          {typeof window !== "undefined" ? window.location.host : "loopback UI"}
        </text>

        {/* Node 2: Rust Daemon */}
        <rect
          x="176"
          y="90"
          width="120"
          height="72"
          rx="8"
          fill="#141310"
          stroke="#141310"
          strokeWidth="1.2"
        />
        <text
          x="236"
          y="119"
          textAnchor="middle"
          fontSize="11.5"
          fontWeight="600"
          fill="#f8f7f3"
          fontFamily="-apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif"
        >
          Rust Daemon
        </text>
        <text
          x="236"
          y="136"
          textAnchor="middle"
          fontSize="9.5"
          fill="#cfcbc0"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        >
          127.0.0.1:8080
        </text>
        <text
          x="236"
          y="150"
          textAnchor="middle"
          fontSize="8.5"
          fill="#a9a499"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        >
          POLICY · SSE
        </text>

        {/* Node 3: Local Engines stack */}
        {[
          { y: 47, label: "Ollama / vLLM", sub: "LLM", dot: "#1b5073" },
          { y: 88, label: "GLM-OCR", sub: "VISION", dot: "#3e4c59" },
          { y: 130, label: "SQLite RAG", sub: "INDEX", dot: "#7a5200" },
          { y: 171, label: "Docker Sandbox", sub: "EXEC", dot: "#23533a" },
        ].map((eng) => (
          <g key={eng.label}>
            <rect
              x="332"
              y={eng.y}
              width="142"
              height="34"
              rx="6"
              fill="#ffffff"
              stroke="#cfcbc0"
              strokeWidth="1.1"
            />
            <circle cx="345" cy={eng.y + 17} r="3" fill={eng.dot} />
            <text
              x="354"
              y={eng.y + 20.5}
              fontSize="10"
              fontWeight="500"
              fill="#141310"
              fontFamily="-apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif"
            >
              {eng.label}
            </text>
            <text
              x="466"
              y={eng.y + 20}
              textAnchor="end"
              fontSize="7.5"
              fill="#6f6b61"
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
            >
              {eng.sub}
            </text>
          </g>
        ))}

        {/* Node 4: SHA-256 Audit Chain */}
        <rect
          x="507"
          y="96"
          width="106"
          height="60"
          rx="8"
          fill="#eaf2ec"
          stroke="#cfe0d4"
          strokeWidth="1.2"
        />
        <text
          x="560"
          y="121"
          textAnchor="middle"
          fontSize="11"
          fontWeight="600"
          fill="#23533a"
          fontFamily="-apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif"
        >
          Audit Chain
        </text>
        <text
          x="560"
          y="138"
          textAnchor="middle"
          fontSize="9.5"
          fill="#23533a"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        >
          SHA-256
        </text>

        {/* Bottom subtle annotation */}
        <text
          x="24"
          y="224"
          fontSize="9"
          fill="#6f6b61"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        >
          FIG. 01 — SOVEREIGN LOCAL INFERENCE &amp; VERIFICATION LOOP
        </text>
      </svg>
    </div>
  );
}

export function LoginPage({ onLogin }: LoginPageProps) {
  const [username, setUsername] = useState("operator");
  const [role, setRole] = useState<UserRole>("admin");
  const [apiUrl, setApiUrl] = useState(getApiBaseUrl());
  const [daemonState, setDaemonState] = useState<
    "checking" | "connected" | "unreachable"
  >("checking");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const trimmed = apiUrl.trim();
    if (!isLoopbackOrPrivateUrl(trimmed)) {
      setDaemonState("unreachable");
      return;
    }
    setDaemonState("checking");
    setApiBaseUrl(trimmed);
    getHealth()
      .then((res) => {
        if (active) {
          setDaemonState(res.status === "ok" ? "connected" : "unreachable");
        }
      })
      .catch(() => {
        if (active) setDaemonState("unreachable");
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
      setError(
        "Daemon URL must use a loopback or private LAN host. Verify your local address and try again.",
      );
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
        err instanceof Error
          ? err.message
          : "Unable to reach the local daemon. Confirm it is running and retry.";
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-[100dvh] bg-[#f8f7f3] text-[#2d2b26] lg:grid lg:grid-cols-[1.15fr_0.85fr]">
      {/* Left Archival Showcase Panel */}
      <section className="flex flex-col justify-between border-b border-[#e4e1d8] bg-[#f4f2ec] px-6 py-8 sm:px-10 lg:min-h-[100dvh] lg:border-r lg:border-b-0 lg:px-14 lg:py-11">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#141310] text-[#f8f7f3]">
              <MarkIcon className="h-4 w-4" />
            </span>
            <span className="text-[15px] font-semibold tracking-[-0.02em] text-[#141310]">
              LocalCodex
            </span>
          </div>
          <Badge tone="green" dot>
            Air-Gapped · Zero Telemetry
          </Badge>
        </div>

        <div className="my-10 space-y-8 lg:my-8">
          <div className="max-w-[540px]">
            <h1 className="font-editorial text-[36px] text-[#141310] sm:text-[42px] lg:text-[48px]">
              Local reasoning. Zero bytes outside.
            </h1>
            <p className="mt-4 text-[15px] leading-[1.65] text-[#5c5950]">
              A sovereign on-premise agentic workbench for document analysis,
              P&amp;ID OCR extraction, indexed retrieval, and sandboxed
              execution on hardware you own.
            </p>
          </div>

          <SovereignArchitectureDiagram />

          <div className="grid gap-4 sm:grid-cols-3">
            {VALUE_POINTS.map((point) => {
              const Icon = point.icon;
              return (
                <div key={point.title} className="space-y-1.5">
                  <div className="flex items-center gap-2 text-[#141310]">
                    <Icon className="h-4 w-4 shrink-0 text-[#3e4c59]" />
                    <span className="text-[12.5px] font-semibold">
                      {point.title}
                    </span>
                  </div>
                  <p className="text-[12px] leading-[1.55] text-[#5c5950]">
                    {point.desc}
                  </p>
                </div>
              );
            })}
          </div>
        </div>

        <div className="font-mono-data flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[#e4e1d8] pt-4 text-[11px] text-[#5c5950]">
          <span>MRPL PS 26117</span>
          <span aria-hidden="true" className="text-[#cfcbc0]">
            ·
          </span>
          <span>Air-Gapped Runtime</span>
          <span aria-hidden="true" className="text-[#cfcbc0]">
            ·
          </span>
          <span>Metal &amp; CUDA</span>
        </div>
      </section>

      {/* Right Sign-in Column */}
      <main className="flex flex-col items-center justify-center px-6 py-12 sm:px-10 lg:px-14">
        <div className="animate-enter w-full max-w-[420px]">
          <form
            onSubmit={handleSubmit}
            className="surface-card space-y-6 p-7 sm:p-8"
            noValidate
          >
            <div>
              <h2 className="font-editorial text-[28px] text-[#141310]">
                Sign in
              </h2>
              <p className="mt-1.5 text-[13.5px] text-[#5c5950]">
                Open an authenticated session against your local daemon.
              </p>
            </div>

            {/* Username */}
            <div className="space-y-1.5">
              <label
                htmlFor="login-username"
                className="block text-[12px] font-medium text-[#2d2b26]"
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
                className="input-archival w-full px-3 py-2 text-[14px]"
              />
            </div>

            {/* Role selector */}
            <div className="space-y-2">
              <span className="block text-[12px] font-medium text-[#2d2b26]">
                Access role
              </span>
              <div
                className="grid grid-cols-3 gap-2"
                role="radiogroup"
                aria-label="Access role"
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
                      className={`btn-press flex flex-col justify-between rounded-lg border px-2.5 py-2.5 text-left ${
                        selected
                          ? "border-[#141310] bg-[#141310] text-white"
                          : "border-[#e4e1d8] bg-[#fbfaf7] text-[#2d2b26] hover:border-[#cfcbc0] hover:bg-white"
                      }`}
                    >
                      <div className="flex w-full items-center justify-between gap-1">
                        <span className="text-[12px] font-semibold">
                          {opt.title}
                        </span>
                        {selected && (
                          <CheckIcon className="h-3 w-3 shrink-0 text-white" />
                        )}
                      </div>
                      <span
                        className={`mt-1 text-[10px] leading-snug ${
                          selected ? "text-white/80" : "text-[#5c5950]"
                        }`}
                      >
                        {opt.desc}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Daemon URL */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="login-api-url"
                  className="text-[12px] font-medium text-[#2d2b26]"
                >
                  Local daemon URL
                </label>
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#5c5950]">
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 rounded-full ${
                      daemonState === "connected"
                        ? "animate-soft-pulse bg-[#23533a]"
                        : daemonState === "unreachable"
                          ? "bg-[#8c2624]"
                          : "animate-soft-pulse bg-[#7a5200]"
                    }`}
                  />
                  {daemonState === "connected"
                    ? "Connected"
                    : daemonState === "unreachable"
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
                className="input-archival font-mono-data w-full px-3 py-2 text-[13px]"
              />
              <p className="text-[11px] leading-relaxed text-[#6f6b61]">
                Loopback or private LAN addresses only. External hosts are
                rejected before any request leaves the browser.
              </p>
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-lg border border-[#ebc8c7] bg-[#f9e7e7] px-3.5 py-2.5 text-[12px] leading-relaxed text-[#8c2624]"
              >
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="btn-press btn-primary w-full py-2.5 text-[13px] font-semibold"
            >
              {submitting ? "Connecting..." : "Sign in to Workbench"}
            </button>
          </form>

          <p className="mt-5 text-center text-[11px] text-[#6f6b61]">
            Session tokens live in browser memory only and clear on exit.
          </p>
        </div>
      </main>
    </div>
  );
}
