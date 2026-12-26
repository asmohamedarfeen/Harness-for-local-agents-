import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { Badge } from "../components/Badge";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  DownloadIcon,
  FileTextIcon,
  PresentationIcon,
  RefreshIcon,
  ShieldIcon,
  TableIcon,
  TerminalIcon,
} from "../components/Icons";
import { downloadArtifact, runWorker } from "../services/api";
import type {
  SandboxIsolationMode,
  Session,
  WorkerResponse,
} from "../types/api";

export interface SandboxPageProps {
  session: Session;
}

type StudioTab = "sandbox" | "docx" | "xlsx" | "pptx";
type BufferId = "script" | "asme" | "lmtd" | "psv";

interface CodeBufferDef {
  id: BufferId;
  filename: string;
  label: string;
  code: string;
}

const CODE_BUFFERS: CodeBufferDef[] = [
  {
    id: "script",
    filename: "script.py",
    label: "Default",
    code: `# Isolated local Python calculation (--network none)
pressure_bar = 14.5
safety_factor = 1.35
design_pressure = pressure_bar * safety_factor
print(f"Design pressure: {design_pressure:.2f} bar")`,
  },
  {
    id: "asme",
    filename: "asme_shell.py",
    label: "ASME Shell",
    code: `# ASME Section VIII Div 1 shell design pressure check
s_mpa, e_eff, r_mm, t_mm = 138.0, 0.85, 1200.0, 18.0
mawp_mpa = (s_mpa * e_eff * t_mm) / (r_mm + 0.6 * t_mm)
print(f"MAWP = {mawp_mpa:.3f} MPa ({mawp_mpa * 10:.2f} bar)")`,
  },
  {
    id: "lmtd",
    filename: "hx_lmtd.py",
    label: "HX LMTD",
    code: `import math
t_hot_in, t_hot_out, t_cold_in, t_cold_out = 180.0, 110.0, 40.0, 95.0
dt1, dt2 = t_hot_in - t_cold_out, t_hot_out - t_cold_in
lmtd = (dt1 - dt2) / math.log(dt1 / dt2)
print(f"dT1={dt1:.1f} C, dT2={dt2:.1f} C, LMTD={lmtd:.2f} C")`,
  },
  {
    id: "psv",
    filename: "psv_check.py",
    label: "PSV Check",
    code: `mawp_bar, operating_bar, psv_set_bar = 16.5, 14.2, 16.5
margin_pct = ((psv_set_bar - operating_bar) / psv_set_bar) * 100.0
compliant = psv_set_bar <= mawp_bar and margin_pct >= 10.0
print(f"Margin: {margin_pct:.1f}% | API-520: {'PASS' if compliant else 'REVIEW'}")`,
  },
];

const INITIAL_BUFFERS: Record<BufferId, string> = CODE_BUFFERS.reduce(
  (acc, item) => {
    acc[item.id] = item.code;
    return acc;
  },
  {} as Record<BufferId, string>,
);

const DEFAULT_CSV = `Parameter,Value,Unit
Operating Pressure,14.5,bar
Safety Factor,1.35,x
Shell Temp,340,C
Design Pressure,,bar`;

const TABS: Array<{ id: StudioTab; label: string; icon: typeof TerminalIcon }> = [
  { id: "sandbox", label: "Python IDE", icon: TerminalIcon },
  { id: "docx", label: "Word .docx", icon: FileTextIcon },
  { id: "xlsx", label: "Excel .xlsx", icon: TableIcon },
  { id: "pptx", label: "Deck .pptx", icon: PresentationIcon },
];

const INPUT_CLS =
  "input-archival w-full rounded-md border-[#e4e4e7] bg-white px-3 py-2 text-[13px] text-[#09090b]";

const EDITOR_LINE_HEIGHT = 22;
const EDITOR_PAD_Y = 16;
const EDITOR_PAD_X = 18;
const EDITOR_FONT_STYLE = {
  fontFamily: 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace',
  fontSize: "13px",
  lineHeight: `${EDITOR_LINE_HEIGHT}px`,
  tabSize: 2,
} as const;

const PYTHON_KEYWORDS = new Set([
  "def",
  "return",
  "import",
  "from",
  "if",
  "else",
  "elif",
  "for",
  "in",
  "while",
  "with",
  "as",
  "try",
  "except",
  "finally",
  "class",
  "lambda",
  "pass",
  "break",
  "continue",
  "raise",
  "yield",
  "and",
  "or",
  "not",
  "is",
  "assert",
  "True",
  "False",
  "None",
]);

const PYTHON_BUILTINS = new Set([
  "print",
  "len",
  "range",
  "sum",
  "min",
  "max",
  "abs",
  "round",
  "float",
  "int",
  "str",
  "list",
  "dict",
  "set",
  "tuple",
  "bool",
  "enumerate",
  "zip",
  "sorted",
  "math",
]);

/**
 * Pure React JSX syntax highlighter for Python (ZERO dangerouslySetInnerHTML).
 * Keeps character widths 1:1 with the overlaid transparent textarea so the caret aligns perfectly.
 */
function highlightPythonLine(line: string, lineIdx: number): ReactNode[] {
  const nodes: ReactNode[] = [];
  const len = line.length;
  let i = 0;
  let tok = 0;

  const push = (text: string, className: string) => {
    nodes.push(
      <span key={`${lineIdx}-${tok++}`} className={className}>
        {text}
      </span>,
    );
  };

  while (i < len) {
    const ch = line[i];

    // Comment
    if (ch === "#") {
      push(line.slice(i), "text-[#6b7280] italic");
      break;
    }

    // String prefix + quote (f"...", r'...', b"...", u"...")
    const nextCh = line[i + 1];
    if (
      (ch === "f" || ch === "F" || ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") &&
      (nextCh === '"' || nextCh === "'")
    ) {
      const quote = nextCh;
      const start = i;
      i += 2;
      while (i < len) {
        if (line[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      push(line.slice(start, i), "text-[#86efac]");
      continue;
    }

    // Plain quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        if (line[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      push(line.slice(start, i), "text-[#86efac]");
      continue;
    }

    // Numeric literal
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < len && /[0-9._a-fA-FxXoObB]/.test(line[i])) {
        i++;
      }
      push(line.slice(start, i), "text-[#fbbf24]");
      continue;
    }

    // Identifier / keyword / builtin / function call
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_]/.test(line[i])) {
        i++;
      }
      const word = line.slice(start, i);
      let j = i;
      while (j < len && line[j] === " ") j++;
      const isCall = line[j] === "(";

      if (PYTHON_KEYWORDS.has(word)) {
        push(word, "text-[#c084fc]");
      } else if (isCall || PYTHON_BUILTINS.has(word)) {
        push(word, "text-[#60a5fa]");
      } else {
        push(word, "text-[#e5e7eb]");
      }
      continue;
    }

    // Operators and punctuation
    if (/[=+\-*/%<>!&|^~:,;()[\]{}.@]/.test(ch)) {
      const start = i;
      while (i < len && /[=+\-*/%<>!&|^~:,;()[\]{}.@]/.test(line[i])) {
        i++;
      }
      push(line.slice(start, i), "text-[#94a3b8]");
      continue;
    }

    // Whitespace or other characters
    const start = i;
    while (i < len && /\s/.test(line[i])) {
      i++;
    }
    if (i === start) i++;
    push(line.slice(start, i), "text-[#e5e7eb]");
  }

  if (nodes.length === 0) {
    return ["\u00a0"];
  }
  return nodes;
}

function getCursorPos(text: string, selectionStart: number): { line: number; col: number } {
  const before = text.slice(0, Math.max(0, selectionStart));
  const lines = before.split("\n");
  return {
    line: lines.length,
    col: (lines[lines.length - 1]?.length ?? 0) + 1,
  };
}

function colIndexToLetter(idx: number): string {
  let n = idx;
  let out = "";
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

function parseCellRef(ref: string): { row: number; col: number } | null {
  const m = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(ref.trim());
  if (!m) return null;
  const colLetters = m[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < colLetters.length; i++) {
    col = col * 26 + (colLetters.charCodeAt(i) - 64);
  }
  return { row: Number(m[2]) - 1, col: col - 1 };
}

/**
 * Safe pure-TS spreadsheet formula evaluator (NO eval / NO new Function).
 * Supports cell refs (B2), SUM/AVG/AVERAGE/MIN/MAX/COUNT ranges, +, -, *, /, unary +/-, parentheses.
 */
function evaluateSheetFormula(
  rawFormula: string,
  rows: Array<Array<string | number>>,
): { ok: boolean; value: number | null; error?: string } {
  const trimmed = rawFormula.trim();
  if (!trimmed) return { ok: false, value: null };
  const expr = trimmed.startsWith("=") ? trimmed.slice(1).trim() : trimmed;
  if (!expr) return { ok: false, value: null };

  const getCellNumber = (row: number, col: number): number => {
    const val = rows[row]?.[col];
    if (typeof val === "number") return Number.isFinite(val) ? val : 0;
    if (typeof val === "string" && val.trim() !== "") {
      const n = Number(val.trim());
      return Number.isFinite(n) ? n : 0;
    }
    return 0;
  };

  let pos = 0;
  const skipWs = () => {
    while (pos < expr.length && /\s/.test(expr[pos])) pos++;
  };

  const readRangeValues = (startRef: string, endRef: string): number[] => {
    const a = parseCellRef(startRef);
    const b = parseCellRef(endRef);
    if (!a || !b) throw new Error(`Invalid range ${startRef}:${endRef}`);
    const r0 = Math.min(a.row, b.row);
    const r1 = Math.max(a.row, b.row);
    const c0 = Math.min(a.col, b.col);
    const c1 = Math.max(a.col, b.col);
    const vals: number[] = [];
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const raw = rows[r]?.[c];
        if (typeof raw === "number" && Number.isFinite(raw)) {
          vals.push(raw);
        } else if (typeof raw === "string" && raw.trim() !== "") {
          const n = Number(raw.trim());
          if (Number.isFinite(n)) vals.push(n);
        }
      }
    }
    return vals;
  };

  const parseFunction = (name: string): number => {
    skipWs();
    if (expr[pos] !== "(") throw new Error(`Expected ( after ${name}`);
    pos++;
    const args: number[] = [];
    skipWs();
    if (expr[pos] !== ")") {
      while (true) {
        skipWs();
        const rangeMatch = /^(\$?[A-Za-z]+\$?\d+)\s*:\s*(\$?[A-Za-z]+\$?\d+)/.exec(expr.slice(pos));
        if (rangeMatch) {
          pos += rangeMatch[0].length;
          args.push(...readRangeValues(rangeMatch[1], rangeMatch[2]));
        } else {
          args.push(parseExpr());
        }
        skipWs();
        if (expr[pos] === ",") {
          pos++;
          continue;
        }
        break;
      }
    }
    skipWs();
    if (expr[pos] !== ")") throw new Error(`Unclosed ${name}(`);
    pos++;

    const upper = name.toUpperCase();
    if (upper === "SUM") return args.reduce((a, b) => a + b, 0);
    if (upper === "AVG" || upper === "AVERAGE") {
      return args.length ? args.reduce((a, b) => a + b, 0) / args.length : 0;
    }
    if (upper === "MIN") return args.length ? Math.min(...args) : 0;
    if (upper === "MAX") return args.length ? Math.max(...args) : 0;
    if (upper === "COUNT") return args.length;
    throw new Error(`Unsupported fn ${upper}`);
  };

  const parsePrimary = (): number => {
    skipWs();
    const ch = expr[pos];
    if (ch === "(") {
      pos++;
      const v = parseExpr();
      skipWs();
      if (expr[pos] !== ")") throw new Error("Unclosed (");
      pos++;
      return v;
    }
    if (ch === "+") {
      pos++;
      return parsePrimary();
    }
    if (ch === "-") {
      pos++;
      return -parsePrimary();
    }

    const numMatch = /^(?:\d+\.?\d*|\.\d+)/.exec(expr.slice(pos));
    if (numMatch) {
      pos += numMatch[0].length;
      return Number(numMatch[0]);
    }

    const identMatch = /^\$?[A-Za-z_][A-Za-z0-9_$]*/.exec(expr.slice(pos));
    if (identMatch) {
      const token = identMatch[0];
      pos += token.length;
      skipWs();
      if (expr[pos] === "(") {
        return parseFunction(token);
      }
      const ref = parseCellRef(token);
      if (ref) return getCellNumber(ref.row, ref.col);
      throw new Error(`Unknown ref ${token}`);
    }

    throw new Error("Syntax error");
  };

  const parseTerm = (): number => {
    let left = parsePrimary();
    while (true) {
      skipWs();
      const op = expr[pos];
      if (op === "*" || op === "/") {
        pos++;
        const right = parsePrimary();
        if (op === "/" && right === 0) throw new Error("#DIV/0!");
        left = op === "*" ? left * right : left / right;
      } else {
        break;
      }
    }
    return left;
  };

  const parseExpr = (): number => {
    let left = parseTerm();
    while (true) {
      skipWs();
      const op = expr[pos];
      if (op === "+" || op === "-") {
        pos++;
        const right = parseTerm();
        left = op === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };

  try {
    const val = parseExpr();
    skipWs();
    if (pos < expr.length) return { ok: false, value: null, error: "Unexpected token" };
    if (!Number.isFinite(val)) return { ok: false, value: null, error: "#NUM!" };
    return { ok: true, value: Number(val.toFixed(6)) };
  } catch (err) {
    return {
      ok: false,
      value: null,
      error: err instanceof Error ? err.message : "#ERR!",
    };
  }
}

function formatCalcNumber(n: number): string {
  if (Math.abs(n) >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 3 });
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toFixed(4)));
}

type DeliverableQaMode = "libreoffice_verified" | "structural_only";

function extractQaMode(res: unknown): DeliverableQaMode | null {
  if (!res || typeof res !== "object") return null;
  const obj = res as Record<string, unknown>;
  const candidates: unknown[] = [obj.qa_mode];
  if (obj.result && typeof obj.result === "object") {
    candidates.push((obj.result as Record<string, unknown>).qa_mode);
  }
  if (obj.data && typeof obj.data === "object") {
    candidates.push((obj.data as Record<string, unknown>).qa_mode);
  }
  if (obj.qa && typeof obj.qa === "object") {
    candidates.push((obj.qa as Record<string, unknown>).qa_mode);
  }
  for (const val of candidates) {
    if (val === "libreoffice_verified" || val === "structural_only") {
      return val;
    }
  }
  return null;
}

function getQaModeBadge(mode: DeliverableQaMode): {
  tone: "green" | "yellow";
  label: string;
} {
  if (mode === "libreoffice_verified") {
    return { tone: "green", label: "LibreOffice Verified" };
  }
  return { tone: "yellow", label: "XML Structure Only" };
}

function extractIsolationMode(res: unknown): SandboxIsolationMode | null {
  if (!res || typeof res !== "object") return null;
  const obj = res as Record<string, unknown>;
  const candidates: unknown[] = [obj.isolation_mode];
  if (obj.result && typeof obj.result === "object") {
    candidates.push((obj.result as Record<string, unknown>).isolation_mode);
  }
  if (obj.data && typeof obj.data === "object") {
    candidates.push((obj.data as Record<string, unknown>).isolation_mode);
  }
  for (const val of candidates) {
    if (
      val === "docker_isolated" ||
      val === "subprocess_restricted" ||
      val === "blocked"
    ) {
      return val;
    }
  }
  return null;
}

function getIsolationPill(mode: SandboxIsolationMode | null): {
  label: string;
  dotCls: string;
  pillCls: string;
  badgeTone: "green" | "yellow" | "red" | "neutral";
  shortLabel: string;
} {
  if (mode === "docker_isolated") {
    return {
      label: "Docker · --network none",
      dotCls: "bg-[#22c55e]",
      pillCls: "border-[#22c55e]/35 bg-[#22c55e]/12 text-[#86efac]",
      badgeTone: "green",
      shortLabel: "docker · no-network",
    };
  }
  if (mode === "subprocess_restricted") {
    return {
      label: "Subprocess Restricted · AST",
      dotCls: "bg-[#f59e0b]",
      pillCls: "border-[#f59e0b]/35 bg-[#f59e0b]/12 text-[#fcd34d]",
      badgeTone: "yellow",
      shortLabel: "subprocess · AST",
    };
  }
  if (mode === "blocked") {
    return {
      label: "Blocked by Policy",
      dotCls: "bg-[#ef4444]",
      pillCls: "border-[#ef4444]/35 bg-[#ef4444]/12 text-[#fca5a5]",
      badgeTone: "red",
      shortLabel: "blocked",
    };
  }
  return {
    label: "Checking isolation...",
    dotCls: "bg-[#71717a]",
    pillCls: "border-[#3f3f46]/60 bg-[#27272a]/70 text-[#a1a1aa]",
    badgeTone: "neutral",
    shortLabel: "checking isolation",
  };
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1.5 text-[11.5px] font-medium text-[#52525b]">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function SandboxPage({ session }: SandboxPageProps) {
  const isReviewer = session.role === "reviewer";
  const gutterRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const activeLineRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);

  const [tab, setTab] = useState<StudioTab>("sandbox");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showRawJson, setShowRawJson] = useState(false);

  const [activeBufferId, setActiveBufferId] = useState<BufferId>("script");
  const [buffers, setBuffers] = useState<Record<BufferId, string>>(INITIAL_BUFFERS);
  const [cursor, setCursor] = useState<{ line: number; col: number }>({ line: 1, col: 1 });
  const [lastCmd, setLastCmd] = useState<string>("");
  const [sandboxActionKind, setSandboxActionKind] = useState<"run_calc" | "check_safety" | "docker_cmd" | null>(null);
  const [sandboxResult, setSandboxResult] = useState<WorkerResponse | null>(null);
  const [isolationMode, setIsolationMode] = useState<SandboxIsolationMode | null>(null);
  const [workbookCheck, setWorkbookCheck] = useState<Record<string, unknown> | null>(null);
  const [qaCheck, setQaCheck] = useState<Record<string, unknown> | null>(null);
  const [qaBusy, setQaBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    runWorker(session.token, {
      worker: "sandbox",
      action: "runtime_status",
      args: {},
    })
      .then((res) => {
        if (cancelled) return;
        const mode = extractIsolationMode(res);
        if (mode) setIsolationMode(mode);
      })
      .catch(() => {
        /* best-effort runtime check; silently ignore if unavailable */
      });
    return () => {
      cancelled = true;
    };
  }, [session.token]);

  const [docTitle, setDocTitle] = useState("Inspection Approval Note");
  const [docSummary, setDocSummary] = useState(
    "Routine ultrasonic thickness inspection completed on Unit-04 heat exchanger.",
  );
  const [docFindings, setDocFindings] = useState(
    "Shell thickness within ASME tolerance\nNo pitting detected on nozzle N2\nNext inspection recommended in 12 months",
  );
  const [docRecommendation, setDocRecommendation] = useState(
    "Approve continued operation at rated pressure.",
  );

  const [sheetName, setSheetName] = useState("Design_Calc");
  const [csvRows, setCsvRows] = useState(DEFAULT_CSV);
  const [formulaCell, setFormulaCell] = useState("B5");
  const [formulaExpr, setFormulaExpr] = useState("=B2*B3");

  const [deckTitle, setDeckTitle] = useState("Unit-04 Readiness Briefing");
  const [deckSubtitle, setDeckSubtitle] = useState("Sovereign Local AI Summary");
  const [deckBullets, setDeckBullets] = useState(
    "Zero external network calls across all inspections\nPSV-401 set pressure verified at 16.5 bar(g)\nRecommended continued operation with 12-month review",
  );

  const [deliverableResult, setDeliverableResult] = useState<WorkerResponse | null>(null);

  const activeBufferDef = useMemo(
    () => CODE_BUFFERS.find((b) => b.id === activeBufferId) ?? CODE_BUFFERS[0],
    [activeBufferId],
  );
  const code = buffers[activeBufferId];
  const isActiveModified = code !== activeBufferDef.code;

  const codeLines = useMemo(() => code.split("\n"), [code]);
  const highlightedLines = useMemo(
    () => codeLines.map((ln, idx) => highlightPythonLine(ln, idx)),
    [codeLines],
  );

  const docFindingList = useMemo(
    () => docFindings.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
    [docFindings],
  );
  const docSummaryWords = useMemo(
    () => docSummary.trim().split(/\s+/).filter(Boolean).length,
    [docSummary],
  );

  const deckBulletList = useMemo(
    () => deckBullets.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
    [deckBullets],
  );

  const parsedGrid = useMemo(() => {
    const rows = csvRows
      .split(/\r?\n/)
      .map((r) => r.trim())
      .filter(Boolean)
      .map((line) =>
        line.split(",").map((cell) => {
          const v = cell.trim();
          const n = Number(v);
          return v !== "" && !Number.isNaN(n) ? n : v;
        }),
      );
    const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 3);
    const targetRef = parseCellRef(formulaCell);
    const evalResult = evaluateSheetFormula(formulaExpr, rows);
    const rowCount = Math.max(rows.length, (targetRef?.row ?? -1) + 1);
    const colCount = Math.max(maxCols, (targetRef?.col ?? -1) + 1);
    return { rows, rowCount, colCount, targetRef, evalResult };
  }, [csvRows, formulaCell, formulaExpr]);

  async function copyText(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((p) => (p === key ? null : p)), 1500);
    } catch {
      /* ignore clipboard errors */
    }
  }

  function syncScroll(el: HTMLTextAreaElement) {
    if (gutterRef.current) gutterRef.current.scrollTop = el.scrollTop;
    if (highlightRef.current) {
      highlightRef.current.scrollTop = el.scrollTop;
      highlightRef.current.scrollLeft = el.scrollLeft;
    }
    if (activeLineRef.current) {
      activeLineRef.current.style.transform = `translateY(${
        EDITOR_PAD_Y + (cursor.line - 1) * EDITOR_LINE_HEIGHT - el.scrollTop
      }px)`;
    }
  }

  function updateCursor(e: SyntheticEvent<HTMLTextAreaElement>) {
    const el = e.currentTarget;
    const next = getCursorPos(el.value, el.selectionStart ?? 0);
    setCursor(next);
    if (activeLineRef.current) {
      activeLineRef.current.style.transform = `translateY(${
        EDITOR_PAD_Y + (next.line - 1) * EDITOR_LINE_HEIGHT - el.scrollTop
      }px)`;
    }
  }

  function switchBuffer(id: BufferId) {
    setActiveBufferId(id);
    setCursor({ line: 1, col: 1 });
    window.requestAnimationFrame(() => {
      if (editorRef.current) {
        editorRef.current.scrollTop = 0;
        editorRef.current.scrollLeft = 0;
      }
      if (gutterRef.current) gutterRef.current.scrollTop = 0;
      if (highlightRef.current) {
        highlightRef.current.scrollTop = 0;
        highlightRef.current.scrollLeft = 0;
      }
      if (activeLineRef.current) {
        activeLineRef.current.style.transform = `translateY(${EDITOR_PAD_Y}px)`;
      }
    });
  }

  function resetActiveBuffer() {
    if (isReviewer) return;
    setBuffers((prev) => ({ ...prev, [activeBufferId]: activeBufferDef.code }));
    setCursor({ line: 1, col: 1 });
  }

  function handleEditorKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void handleSandboxAction("run_calc");
      return;
    }
    if (e.key !== "Tab" || isReviewer) return;
    e.preventDefault();
    const el = e.currentTarget;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const nextCode = `${code.slice(0, start)}  ${code.slice(end)}`;
    setBuffers((prev) => ({ ...prev, [activeBufferId]: nextCode }));
    window.requestAnimationFrame(() => {
      if (editorRef.current) {
        editorRef.current.selectionStart = editorRef.current.selectionEnd = start + 2;
        setCursor(getCursorPos(nextCode, start + 2));
      }
    });
  }

  async function runDeliverable(
    action: string,
    args: Record<string, unknown>,
    failMsg: string,
  ) {
    if (isReviewer || busy) return;
    setError("");
    setWorkbookCheck(null);
    setQaCheck(null);
    setBusy(true);
    try {
      setDeliverableResult(
        await runWorker(session.token, { worker: "deliverables", action, args }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : failMsg);
    } finally {
      setBusy(false);
    }
  }

  async function handleSandboxAction(
    action: "check_safety" | "run_calc" | "docker_cmd",
  ) {
    if (isReviewer || busy || (action !== "docker_cmd" && !code.trim())) return;
    setError("");
    setBusy(true);
    setSandboxActionKind(action);
    const filename = activeBufferDef.filename;
    if (action === "run_calc") setLastCmd(`python3 -I ${filename}`);
    else if (action === "check_safety") setLastCmd(`ast-safety-check ${filename}`);
    else setLastCmd(`docker-spec --network none --memory 2048m --cpus 2 ${filename}`);

    try {
      const args =
        action === "docker_cmd"
          ? { script_path: filename, memory_mb: 2048, cpus: 2.0, pids_limit: 128 }
          : { code, timeout_s: 10 };
      const res = await runWorker(session.token, { worker: "sandbox", action, args });
      setSandboxResult(res);
      const nextMode = extractIsolationMode(res);
      if (nextMode && nextMode !== "blocked") setIsolationMode(nextMode);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sandbox execution failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyWorkbook(path: string) {
    if (isReviewer || busy) return;
    setError("");
    setBusy(true);
    try {
      const res = await runWorker(session.token, {
        worker: "deliverables",
        action: "verify_workbook",
        args: { path },
      });
      setWorkbookCheck((res.result ?? res) as Record<string, unknown>);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Workbook verification failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyQa(path: string) {
    if (isReviewer || busy || qaBusy) return;
    setError("");
    setQaBusy(true);
    try {
      const res = await runWorker(session.token, {
        worker: "deliverables",
        action: "verify_qa",
        args: { path },
      });
      setQaCheck((res.result ?? res) as Record<string, unknown>);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Deliverable QA verification failed.",
      );
    } finally {
      setQaBusy(false);
    }
  }

  function onSubmitDocx(e: FormEvent) {
    e.preventDefault();
    const findings = docFindingList.map((detail, i) => ({
      title: `Finding ${i + 1}`,
      detail,
    }));
    void runDeliverable(
      "create_approval_note",
      {
        output_path: `artifacts/approval-note-${Date.now()}.docx`,
        title: docTitle.trim() || "Approval Note",
        summary: docSummary.trim(),
        findings,
        recommendation: docRecommendation.trim(),
      },
      "Failed to generate .docx.",
    );
  }

  function onSubmitXlsx(e: FormEvent) {
    e.preventDefault();
    const formulas: Record<string, string> = {};
    if (formulaCell.trim() && formulaExpr.trim()) {
      formulas[formulaCell.trim()] = formulaExpr.trim();
    }
    void runDeliverable(
      "create_workbook",
      {
        output_path: `artifacts/workbook-${Date.now()}.xlsx`,
        sheet_name: sheetName.trim() || "Sheet1",
        rows: parsedGrid.rows,
        formulas,
      },
      "Failed to generate .xlsx.",
    );
  }

  function onSubmitPptx(e: FormEvent) {
    e.preventDefault();
    void runDeliverable(
      "create_board_deck",
      {
        output_path: `artifacts/board-deck-${Date.now()}.pptx`,
        title: deckTitle.trim() || "Executive Briefing",
        subtitle: deckSubtitle.trim(),
        slides: [
          { title: "Executive Summary", bullets: deckBulletList },
          {
            title: "Recommendation & Next Steps",
            bullets: [
              "Maintain zero-egress on-premise AI workflow",
              "Archive sealed deliverable with SHA-256 checksum",
            ],
          },
        ],
      },
      "Failed to generate .pptx.",
    );
  }

  const artifactPath =
    typeof deliverableResult?.artifact_path === "string"
      ? deliverableResult.artifact_path
      : typeof deliverableResult?.artifact?.path === "string"
        ? deliverableResult.artifact.path
        : null;
  const artifactSha =
    typeof deliverableResult?.sha256 === "string"
      ? deliverableResult.sha256
      : typeof deliverableResult?.artifact?.sha256 === "string"
        ? deliverableResult.artifact.sha256
        : null;
  const qaMode = extractQaMode(qaCheck) ?? extractQaMode(deliverableResult);
  const qaBadge = qaMode ? getQaModeBadge(qaMode) : null;

  const sandboxPayload = sandboxResult
    ? ((sandboxResult.result ?? sandboxResult) as {
        ok?: boolean;
        safe?: boolean;
        stdout?: string;
        stderr?: string;
        exit_code?: number;
        duration_ms?: number;
        violations?: string[];
        command?: string[];
        isolation_mode?: SandboxIsolationMode;
      })
    : null;

  const resultIsolationMode = sandboxResult ? extractIsolationMode(sandboxResult) : null;
  const liveIsolationMode = resultIsolationMode ?? isolationMode;
  const isolationPill = getIsolationPill(liveIsolationMode);
  const resultIsolationPill = resultIsolationMode ? getIsolationPill(resultIsolationMode) : null;

  const sandboxOutputText = sandboxPayload
    ? Array.isArray(sandboxPayload.command)
      ? sandboxPayload.command.join(" ")
      : [sandboxPayload.stdout, sandboxPayload.stderr].filter(Boolean).join("\n")
    : "";

  const isPolicyBlock =
    typeof sandboxPayload?.stderr === "string" &&
    sandboxPayload.stderr.includes("Script rejected by safety policy");

  const sandboxOk =
    sandboxPayload?.ok === true ||
    sandboxPayload?.safe === true ||
    Array.isArray(sandboxPayload?.command);

  const sandboxPill = sandboxPayload
    ? Array.isArray(sandboxPayload.command)
      ? { label: "DOCKER", cls: "border-[#38bdf8]/40 bg-[#38bdf8]/15 text-[#7dd3fc]" }
      : sandboxPayload.safe !== undefined
        ? sandboxPayload.safe
          ? { label: "SAFE", cls: "border-[#22c55e]/40 bg-[#22c55e]/15 text-[#86efac]" }
          : { label: "BLOCKED", cls: "border-[#f59e0b]/40 bg-[#f59e0b]/15 text-[#fcd34d]" }
        : sandboxPayload.ok
          ? { label: "PASS", cls: "border-[#22c55e]/40 bg-[#22c55e]/15 text-[#86efac]" }
          : isPolicyBlock
            ? { label: "BLOCKED", cls: "border-[#f59e0b]/40 bg-[#f59e0b]/15 text-[#fcd34d]" }
            : { label: "ERR", cls: "border-[#ef4444]/40 bg-[#ef4444]/15 text-[#fca5a5]" }
    : null;

  const activeLineOffset =
    EDITOR_PAD_Y +
    (cursor.line - 1) * EDITOR_LINE_HEIGHT -
    (editorRef.current?.scrollTop ?? 0);

  return (
    <div className="animate-enter space-y-4">
      {/* Compact top studio bar */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-[20px] font-semibold tracking-[-0.025em] text-[#09090b]">
            Sandbox
          </h1>
          <div
            role="tablist"
            aria-label="Sandbox studios"
            className="inline-flex items-center rounded-lg border border-[#e4e4e7] bg-[#f4f4f5] p-0.5"
          >
            {TABS.map((t) => {
              const Icon = t.icon;
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setTab(t.id);
                    setError("");
                  }}
                  className={`btn-press inline-flex items-center gap-1.5 rounded-[6px] border px-2.5 py-1 text-[12px] font-medium ${
                    active
                      ? "border-[#e4e4e7] bg-white text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.06)]"
                      : "border-transparent text-[#52525b] hover:text-[#09090b]"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>
        </div>
        {tab === "sandbox" && (
          <Badge tone={isolationPill.badgeTone} dot>
            {isolationPill.shortLabel}
          </Badge>
        )}
      </header>

      {isReviewer && (
        <div className="rounded-md border border-[#fde68a] bg-[#fffbeb] px-3.5 py-2 text-[12.5px] text-[#92400e]">
          Reviewer role is read-only. Execution and generation are disabled.
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="rounded-md border border-[#fecaca] bg-[#fef2f2] px-3.5 py-2 text-[12.5px] text-[#991b1b]"
        >
          {error}
        </div>
      )}

      {/* PYTHON IDE — Authentic Dark Carbon Obsidian Window */}
      {tab === "sandbox" && (
        <section className="surface-ide overflow-hidden rounded-xl border border-[#252a34] bg-[#0f1115] shadow-[0_10px_30px_rgba(9,9,11,0.14)]">
          {/* IDE Tab Bar */}
          <div className="flex min-h-[40px] flex-wrap items-center justify-between gap-2 border-b border-[#252a34] bg-[#161920] pr-2.5">
            <div className="flex min-w-0 items-center overflow-x-auto">
              {CODE_BUFFERS.map((buf) => {
                const active = buf.id === activeBufferId;
                const modified = buffers[buf.id] !== buf.code;
                return (
                  <button
                    key={buf.id}
                    type="button"
                    onClick={() => switchBuffer(buf.id)}
                    className={`group relative flex h-[40px] shrink-0 items-center gap-2 border-r border-[#252a34]/80 border-t-2 px-3.5 text-[12px] transition-colors ${
                      active
                        ? "border-t-[#38bdf8] bg-[#0f1115] font-medium text-[#f8fafc]"
                        : "border-t-transparent bg-transparent text-[#8b949e] hover:bg-[#1c202a]/70 hover:text-[#e5e7eb]"
                    }`}
                  >
                    <span
                      className={`font-mono-data text-[10px] font-semibold ${
                        active ? "text-[#38bdf8]" : "text-[#6b7280]"
                      }`}
                    >
                      py
                    </span>
                    <span className="font-mono-data">{buf.filename}</span>
                    {modified && (
                      <span
                        title="Modified from preset"
                        className="h-1.5 w-1.5 rounded-full bg-[#38bdf8]"
                      />
                    )}
                  </button>
                );
              })}
            </div>

            <div className="flex shrink-0 items-center gap-1.5 py-1.5 pl-2">
              {isActiveModified && (
                <button
                  type="button"
                  disabled={isReviewer}
                  onClick={resetActiveBuffer}
                  title="Reset buffer to preset"
                  className="btn-press inline-flex h-[26px] items-center gap-1 rounded-md border border-[#2d3340] bg-transparent px-2 text-[11px] font-medium text-[#94a3b8] hover:border-[#3e4656] hover:bg-[#1c202a] hover:text-[#f8fafc] disabled:opacity-40"
                >
                  <RefreshIcon className="h-3 w-3" />
                  <span className="hidden sm:inline">Reset</span>
                </button>
              )}
              <button
                type="button"
                disabled={isReviewer || busy}
                onClick={() => void handleSandboxAction("docker_cmd")}
                className="btn-press inline-flex h-[26px] items-center gap-1 rounded-md border border-[#2d3340] bg-[#1c202a] px-2.5 text-[11.5px] font-medium text-[#cbd5e1] hover:border-[#475569] hover:text-white disabled:opacity-40"
              >
                <span>Docker Cmd</span>
              </button>
              <button
                type="button"
                disabled={isReviewer || busy}
                onClick={() => void handleSandboxAction("check_safety")}
                className="btn-press inline-flex h-[26px] items-center gap-1 rounded-md border border-[#2d3340] bg-[#1c202a] px-2.5 text-[11.5px] font-medium text-[#cbd5e1] hover:border-[#475569] hover:text-white disabled:opacity-40"
              >
                <ShieldIcon className="h-3 w-3 text-[#60a5fa]" />
                <span>Safety</span>
              </button>
              <button
                type="button"
                disabled={isReviewer || busy}
                onClick={() => void handleSandboxAction("run_calc")}
                className="btn-press inline-flex h-[26px] items-center gap-1.5 rounded-md border border-[#f8fafc] bg-[#f8fafc] px-3 text-[11.5px] font-semibold text-[#09090b] hover:bg-[#e2e8f0] disabled:opacity-45"
              >
                <span>{busy && sandboxActionKind === "run_calc" ? "Running…" : "Run"}</span>
                {!(busy && sandboxActionKind === "run_calc") && (
                  <kbd className="font-mono-data hidden items-center gap-0.5 rounded border border-[#09090b]/20 bg-[#09090b]/5 px-1 text-[10px] font-medium tracking-[0.04em] text-[#3f3f46] sm:inline-flex">
                    <span>⌘</span>
                    <span>↵</span>
                  </kbd>
                )}
              </button>
            </div>
          </div>

          {/* Split Workbench Body */}
          <div className="grid grid-cols-1 lg:grid-cols-[1.35fr_0.95fr]">
            {/* Left: Real Syntax-Highlighted Code Editor */}
            <div className="relative flex h-[400px] min-w-0 bg-[#0f1115]">
              {/* Line-number gutter */}
              <div
                ref={gutterRef}
                aria-hidden="true"
                className="font-mono-data w-[52px] shrink-0 select-none overflow-hidden border-r border-[#1f2430] bg-[#12151b] text-right tabular-nums"
                style={{
                  ...EDITOR_FONT_STYLE,
                  paddingTop: `${EDITOR_PAD_Y}px`,
                  paddingBottom: `${EDITOR_PAD_Y}px`,
                }}
              >
                {codeLines.map((_, idx) => {
                  const lineNo = idx + 1;
                  const active = lineNo === cursor.line;
                  return (
                    <div
                      key={idx}
                      style={{ height: `${EDITOR_LINE_HEIGHT}px` }}
                      className={`pr-3 ${
                        active
                          ? "border-r-2 border-[#38bdf8] bg-[#1c202a]/70 font-medium text-[#e5e7eb]"
                          : "border-r-2 border-transparent text-[#4b5563]"
                      }`}
                    >
                      {lineNo}
                    </div>
                  );
                })}
              </div>

              {/* Highlighted code + overlaid transparent textarea */}
              <div className="relative min-w-0 flex-1 overflow-hidden">
                {/* Active line background bar */}
                <div
                  ref={activeLineRef}
                  aria-hidden="true"
                  className="pointer-events-none absolute right-0 left-0 bg-[#1c202a]"
                  style={{
                    height: `${EDITOR_LINE_HEIGHT}px`,
                    top: 0,
                    transform: `translateY(${activeLineOffset}px)`,
                  }}
                />

                {/* Syntax highlight pre layer */}
                <div
                  ref={highlightRef}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 overflow-hidden"
                >
                  <pre
                    className="m-0 min-h-full whitespace-pre"
                    style={{
                      ...EDITOR_FONT_STYLE,
                      padding: `${EDITOR_PAD_Y}px ${EDITOR_PAD_X}px`,
                    }}
                  >
                    {highlightedLines.map((nodes, idx) => (
                      <div key={idx} style={{ height: `${EDITOR_LINE_HEIGHT}px` }}>
                        {nodes}
                      </div>
                    ))}
                  </pre>
                </div>

                {/* Transparent-text interactive textarea */}
                <textarea
                  ref={editorRef}
                  value={code}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  autoCorrect="off"
                  wrap="off"
                  disabled={isReviewer}
                  aria-label={`${activeBufferDef.filename} Python editor`}
                  onChange={(e) => {
                    const val = e.target.value;
                    setBuffers((prev) => ({ ...prev, [activeBufferId]: val }));
                    setCursor(getCursorPos(val, e.target.selectionStart ?? 0));
                  }}
                  onKeyDown={handleEditorKeyDown}
                  onKeyUp={updateCursor}
                  onClick={updateCursor}
                  onSelect={updateCursor}
                  onFocus={updateCursor}
                  onScroll={(e) => syncScroll(e.currentTarget)}
                  className="relative z-10 m-0 h-full w-full resize-none overflow-auto border-0 bg-transparent text-transparent caret-[#f8fafc] outline-none selection:bg-[#38bdf8]/25 selection:text-transparent focus-visible:outline-none disabled:cursor-not-allowed"
                  style={{
                    ...EDITOR_FONT_STYLE,
                    padding: `${EDITOR_PAD_Y}px ${EDITOR_PAD_X}px`,
                  }}
                />
              </div>
            </div>

            {/* Right: Live Carbon Terminal Output Console */}
            <div className="flex h-[320px] min-w-0 flex-col border-t border-[#252a34] bg-[#0b0d11] lg:h-[400px] lg:border-t-0 lg:border-l">
              <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[#252a34] bg-[#12151b] px-3">
                <div className="flex min-w-0 items-center gap-2">
                  <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-[#60a5fa]" />
                  <span className="font-mono-data text-[10.5px] font-semibold tracking-[0.08em] text-[#94a3b8]">
                    TERMINAL
                  </span>
                  {sandboxPill && (
                    <span
                      className={`font-mono-data inline-flex items-center rounded border px-1.5 py-[1px] text-[10px] font-semibold tracking-[0.04em] ${sandboxPill.cls}`}
                    >
                      {sandboxPill.label}
                    </span>
                  )}
                  {resultIsolationPill && (
                    <span
                      className={`font-mono-data hidden items-center gap-1.5 rounded border px-1.5 py-[1px] text-[10px] font-medium xl:inline-flex ${resultIsolationPill.pillCls}`}
                    >
                      <span
                        aria-hidden="true"
                        className={`h-1.5 w-1.5 rounded-full ${resultIsolationPill.dotCls}`}
                      />
                      <span>{resultIsolationPill.label}</span>
                    </span>
                  )}
                  {typeof sandboxPayload?.exit_code === "number" && (
                    <span
                      className={`font-mono-data text-[10.5px] tabular-nums ${
                        sandboxPayload.exit_code === 0 ? "text-[#86efac]" : "text-[#fca5a5]"
                      }`}
                    >
                      exit {sandboxPayload.exit_code}
                    </span>
                  )}
                  {typeof sandboxPayload?.duration_ms === "number" && (
                    <span className="font-mono-data text-[10.5px] tabular-nums text-[#64748b]">
                      {sandboxPayload.duration_ms.toFixed(1)} ms
                    </span>
                  )}
                </div>

                {sandboxPayload && (
                  <div className="flex shrink-0 items-center gap-1">
                    {sandboxOutputText && (
                      <button
                        type="button"
                        onClick={() => void copyText(sandboxOutputText, "console")}
                        className="btn-press inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[#94a3b8] hover:bg-[#1c202a] hover:text-[#f8fafc]"
                      >
                        {copiedKey === "console" ? (
                          <>
                            <CheckIcon className="h-3 w-3 text-[#86efac]" />
                            <span className="text-[#86efac]">Copied</span>
                          </>
                        ) : (
                          <>
                            <CopyIcon className="h-3 w-3" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setSandboxResult(null);
                        setLastCmd("");
                      }}
                      className="btn-press rounded px-1.5 py-0.5 text-[10.5px] text-[#94a3b8] hover:bg-[#1c202a] hover:text-[#f8fafc]"
                    >
                      Clear
                    </button>
                  </div>
                )}
              </div>

              <div className="font-mono-data flex-1 overflow-auto px-4 py-3 text-[12px] leading-[1.6]">
                {busy && sandboxActionKind ? (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2 text-[#94a3b8]">
                      <span className="text-[#38bdf8]">$</span>
                      <span>{lastCmd}</span>
                    </div>
                    <div className="animate-shimmer h-3 w-3/5 rounded bg-[#1c202a]" />
                    <div className="text-[11px] text-[#64748b]">
                      {liveIsolationMode === "docker_isolated"
                        ? "Executing inside isolated Docker (--network none) runtime…"
                        : liveIsolationMode === "subprocess_restricted"
                          ? "Executing inside AST-restricted subprocess runtime…"
                          : "Checking runtime isolation and executing…"}
                    </div>
                  </div>
                ) : !sandboxPayload ? (
                  <div className="flex items-center gap-2 text-[#64748b]">
                    <span className="text-[#38bdf8]">$</span>
                    <span>ready — press ⌘ + ↵ to run</span>
                    <span
                      aria-hidden="true"
                      className="inline-block h-3.5 w-[6px] rounded-[1px] bg-[#38bdf8]/80 animate-soft-pulse"
                    />
                  </div>
                ) : (
                  <div className="space-y-3">
                    {lastCmd && (
                      <div className="flex items-start gap-2 border-b border-[#1f2430] pb-2 text-[#94a3b8]">
                        <span className="shrink-0 text-[#38bdf8]">$</span>
                        <span className="break-all">{lastCmd}</span>
                      </div>
                    )}

                    {Array.isArray(sandboxPayload.command) && (
                      <div className="rounded-lg border border-[#252a34] bg-[#12151b] p-3">
                        <div className="mb-1.5 text-[10px] font-semibold tracking-[0.06em] text-[#7dd3fc]">
                          GENERATED DOCKER COMMAND
                        </div>
                        <pre className="whitespace-pre-wrap break-all text-[11.5px] leading-relaxed text-[#e5e7eb]">
                          {sandboxPayload.command.join(" ")}
                        </pre>
                      </div>
                    )}

                    {sandboxPayload.stdout && (
                      <pre className="whitespace-pre-wrap text-[12px] leading-relaxed text-[#e4e7ec]">
                        {sandboxPayload.stdout}
                      </pre>
                    )}

                    {sandboxPayload.stderr && (
                      <div className="space-y-1">
                        <div
                          className={`text-[10px] font-semibold tracking-[0.06em] ${
                            isPolicyBlock ? "text-[#fcd34d]" : "text-[#fca5a5]"
                          }`}
                        >
                          {isPolicyBlock ? "SAFETY GUARD (EXPECTED PROTECTION)" : "STDERR"}
                        </div>
                        <pre
                          className={`whitespace-pre-wrap rounded-lg border p-2.5 text-[11.5px] leading-relaxed ${
                            isPolicyBlock
                              ? "border-[#f59e0b]/40 bg-[#f59e0b]/10 text-[#fcd34d]"
                              : "border-[#ef4444]/35 bg-[#ef4444]/10 text-[#fca5a5]"
                          }`}
                        >
                          {sandboxPayload.stderr}
                        </pre>
                      </div>
                    )}

                    {Array.isArray(sandboxPayload.violations) &&
                      sandboxPayload.violations.length > 0 &&
                      !isPolicyBlock && (
                        <div className="space-y-1.5">
                          <div className="text-[10px] font-semibold tracking-[0.06em] text-[#fcd34d]">
                            SAFETY VIOLATIONS ({sandboxPayload.violations.length})
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {sandboxPayload.violations.map((v, i) => (
                              <span
                                key={i}
                                className="rounded-md border border-[#f59e0b]/40 bg-[#f59e0b]/15 px-2 py-1 text-[11px] text-[#fcd34d]"
                              >
                                {v}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                    {!sandboxPayload.stdout &&
                      !sandboxPayload.stderr &&
                      !Array.isArray(sandboxPayload.command) &&
                      (!sandboxPayload.violations || sandboxPayload.violations.length === 0) && (
                        <div className={sandboxOk ? "text-[#86efac]" : "text-[#fca5a5]"}>
                          {sandboxPayload.safe
                            ? "Static AST check passed — zero unsafe imports or egress calls."
                            : sandboxOk
                              ? "Completed with no stdout."
                              : "Execution returned an error."}
                        </div>
                      )}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* IDE Status Bar */}
          <div className="font-mono-data flex h-7 items-center justify-between gap-3 border-t border-[#252a34] bg-[#161920] px-3.5 text-[11px] text-[#8b949e]">
            <div className="flex min-w-0 items-center gap-2 truncate">
              <span
                className={`inline-flex shrink-0 items-center gap-1.5 rounded border px-1.5 py-[1px] text-[10.5px] font-medium ${isolationPill.pillCls}`}
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${isolationPill.dotCls}`}
                />
                <span>{isolationPill.label}</span>
              </span>
              <span className="hidden truncate text-[#64748b] sm:inline">
                {liveIsolationMode === "docker_isolated"
                  ? "Python 3.12 · 2048 MB · 2 vCPU"
                  : liveIsolationMode === "subprocess_restricted"
                    ? "Python 3.12 · local restricted"
                    : "Python 3.12"}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-3 tabular-nums">
              {isActiveModified && <span className="text-[#38bdf8]">Modified</span>}
              <span>
                Ln {cursor.line}, Col {cursor.col}
              </span>
              <span className="hidden sm:inline">{codeLines.length} lines</span>
              <span className="hidden md:inline">UTF-8</span>
            </div>
          </div>
        </section>
      )}

      {/* WORD (.docx) — Smart Split Studio with Document Structure Tree */}
      {tab === "docx" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_1.1fr]">
          <form
            onSubmit={onSubmitDocx}
            className="surface-card space-y-3.5 rounded-xl border border-[#e4e4e7] bg-white p-5"
          >
            <Field label="Document title">
              <input
                disabled={isReviewer}
                value={docTitle}
                onChange={(e) => setDocTitle(e.target.value)}
                className={INPUT_CLS}
              />
            </Field>
            <Field label="Executive summary">
              <textarea
                rows={3}
                disabled={isReviewer}
                value={docSummary}
                onChange={(e) => setDocSummary(e.target.value)}
                className={INPUT_CLS}
              />
            </Field>
            <Field label="Findings (one per line)">
              <textarea
                rows={4}
                disabled={isReviewer}
                value={docFindings}
                onChange={(e) => setDocFindings(e.target.value)}
                className={INPUT_CLS}
              />
            </Field>
            <Field label="Recommendation">
              <input
                disabled={isReviewer}
                value={docRecommendation}
                onChange={(e) => setDocRecommendation(e.target.value)}
                className={INPUT_CLS}
              />
            </Field>
            <button
              type="submit"
              disabled={isReviewer || busy}
              className="btn-press btn-primary rounded-md px-4 py-2 text-[12.5px] font-medium"
            >
              {busy ? "Generating…" : "Generate .docx"}
            </button>
          </form>

          <section className="surface-card flex flex-col overflow-hidden rounded-xl border border-[#e4e4e7] bg-white">
            <div className="flex h-9 items-center justify-between border-b border-[#252a34] bg-[#0f1115] px-3.5">
              <div className="flex items-center gap-2">
                <FileTextIcon className="h-3.5 w-3.5 text-[#60a5fa]" />
                <span className="font-mono-data text-[10.5px] font-semibold tracking-[0.06em] text-[#e5e7eb]">
                  DOCUMENT TREE
                </span>
              </div>
              <span className="font-mono-data text-[10.5px] text-[#94a3b8]">
                .docx
              </span>
            </div>

            <div className="flex-1 space-y-1 p-4 text-[12.5px]">
              {/* Root node */}
              <div className="flex items-center justify-between rounded-lg border border-[#e4e4e7] bg-[#fafafa] px-3 py-2">
                <span className="font-mono-data text-[11px] font-semibold text-[#52525b]">
                  H1 · TITLE
                </span>
                <span className="truncate pl-3 font-semibold text-[#09090b]">
                  {docTitle.trim() || "Untitled Approval Note"}
                </span>
              </div>

              <div className="ml-4 space-y-2 border-l border-[#e4e4e7] pt-1.5 pl-4">
                <div className="rounded-lg border border-[#e4e4e7] bg-white p-3">
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="font-mono-data text-[10.5px] font-semibold text-[#71717a]">
                      SUMMARY
                    </span>
                    <Badge tone="neutral">{docSummaryWords}w</Badge>
                  </div>
                  <p className="text-[12.5px] leading-relaxed text-[#27272a]">
                    {docSummary.trim() || "—"}
                  </p>
                </div>

                <div className="rounded-lg border border-[#e4e4e7] bg-white p-3">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="font-mono-data text-[10.5px] font-semibold text-[#71717a]">
                      FINDINGS
                    </span>
                    <Badge tone="blue">{docFindingList.length} items</Badge>
                  </div>
                  {docFindingList.length === 0 ? (
                    <p className="text-[12px] text-[#71717a]">No findings added.</p>
                  ) : (
                    <ol className="space-y-1.5">
                      {docFindingList.map((item, idx) => (
                        <li
                          key={idx}
                          className="flex items-start gap-2.5 text-[12.5px] text-[#27272a]"
                        >
                          <span className="font-mono-data mt-[1px] shrink-0 rounded bg-[#f4f4f5] px-1.5 py-0.5 text-[10px] font-semibold text-[#52525b]">
                            {String(idx + 1).padStart(2, "0")}
                          </span>
                          <span>{item}</span>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>

                <div className="rounded-lg border border-[#bfdbfe] bg-[#eff6ff] p-3">
                  <div className="mb-1 font-mono-data text-[10.5px] font-semibold text-[#1d4ed8]">
                    RECOMMENDATION
                  </div>
                  <p className="text-[12.5px] font-medium text-[#1e3a8a]">
                    {docRecommendation.trim() || "—"}
                  </p>
                </div>

                <div className="flex items-center justify-between rounded-md border border-dashed border-[#d4d4d8] bg-[#fafafa] px-3 py-1.5 text-[11px]">
                  <span className="font-mono-data text-[#71717a]">output</span>
                  <span className="font-mono-data text-[#27272a]">
                    artifacts/approval-note-*.docx
                  </span>
                </div>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* EXCEL (.xlsx) — Smart Split Studio with Formula-Evaluating Interactive Grid */}
      {tab === "xlsx" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[0.95fr_1.2fr]">
          <form
            onSubmit={onSubmitXlsx}
            className="surface-card space-y-3.5 rounded-xl border border-[#e4e4e7] bg-white p-5"
          >
            <Field label="Sheet name">
              <input
                disabled={isReviewer}
                value={sheetName}
                onChange={(e) => setSheetName(e.target.value)}
                className={INPUT_CLS}
              />
            </Field>
            <Field label="CSV rows">
              <textarea
                rows={5}
                spellCheck={false}
                disabled={isReviewer}
                value={csvRows}
                onChange={(e) => setCsvRows(e.target.value)}
                className={`${INPUT_CLS} font-mono-data text-[12px]`}
              />
            </Field>
            <div className="grid grid-cols-[110px_1fr] gap-3">
              <Field label="Formula cell">
                <input
                  disabled={isReviewer}
                  value={formulaCell}
                  onChange={(e) => setFormulaCell(e.target.value.toUpperCase())}
                  placeholder="B5"
                  className={`${INPUT_CLS} font-mono-data`}
                />
              </Field>
              <Field label="Formula expression">
                <input
                  disabled={isReviewer}
                  value={formulaExpr}
                  onChange={(e) => setFormulaExpr(e.target.value)}
                  placeholder="=B2*B3"
                  className={`${INPUT_CLS} font-mono-data`}
                />
              </Field>
            </div>
            <button
              type="submit"
              disabled={isReviewer || busy}
              className="btn-press btn-primary rounded-md px-4 py-2 text-[12.5px] font-medium"
            >
              {busy ? "Generating…" : "Generate .xlsx"}
            </button>
          </form>

          <section className="surface-card flex flex-col overflow-hidden rounded-xl border border-[#e4e4e7] bg-white">
            {/* Dark formula inspector bar */}
            <div className="flex h-9 items-center justify-between gap-2 border-b border-[#252a34] bg-[#0f1115] px-3.5">
              <div className="flex min-w-0 items-center gap-2">
                <TableIcon className="h-3.5 w-3.5 shrink-0 text-[#86efac]" />
                <span className="font-mono-data text-[10.5px] font-semibold text-[#e5e7eb]">
                  {sheetName.trim() || "Sheet1"}
                </span>
                <span className="font-mono-data rounded bg-[#1c202a] px-1.5 py-[1px] text-[10.5px] text-[#38bdf8]">
                  fx {formulaCell.trim() || "—"}
                </span>
                <span className="font-mono-data truncate text-[11px] text-[#cbd5e1]">
                  {formulaExpr.trim() || "—"}
                </span>
              </div>
              <span
                className={`font-mono-data shrink-0 rounded border px-1.5 py-[1px] text-[10.5px] font-semibold tabular-nums ${
                  parsedGrid.evalResult.ok && parsedGrid.evalResult.value !== null
                    ? "border-[#22c55e]/40 bg-[#22c55e]/15 text-[#86efac]"
                    : "border-[#f59e0b]/40 bg-[#f59e0b]/15 text-[#fcd34d]"
                }`}
              >
                {parsedGrid.evalResult.ok && parsedGrid.evalResult.value !== null
                  ? `= ${formatCalcNumber(parsedGrid.evalResult.value)}`
                  : parsedGrid.evalResult.error || "—"}
              </span>
            </div>

            {/* Interactive grid */}
            <div className="flex-1 overflow-auto">
              <table className="w-full border-collapse text-[12px]">
                <thead>
                  <tr className="border-b border-[#e4e4e7] bg-[#f4f4f5]">
                    <th className="w-9 border-r border-[#e4e4e7] px-2 py-1.5 text-center font-mono-data text-[10.5px] font-medium text-[#71717a]" />
                    {Array.from({ length: parsedGrid.colCount }, (_, ci) => (
                      <th
                        key={ci}
                        className="border-r border-[#e4e4e7] px-3 py-1.5 text-left font-mono-data text-[10.5px] font-semibold text-[#52525b] last:border-r-0"
                      >
                        {colIndexToLetter(ci)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e4e4e7]">
                  {Array.from({ length: parsedGrid.rowCount }, (_, ri) => (
                    <tr
                      key={ri}
                      className={ri === 0 ? "bg-[#fafafa] font-semibold" : "hover:bg-[#fafafa]/80"}
                    >
                      <td className="border-r border-[#e4e4e7] bg-[#f4f4f5] px-2 py-2 text-center font-mono-data text-[10.5px] tabular-nums text-[#71717a]">
                        {ri + 1}
                      </td>
                      {Array.from({ length: parsedGrid.colCount }, (_, ci) => {
                        const isFormulaCell =
                          parsedGrid.targetRef?.row === ri &&
                          parsedGrid.targetRef?.col === ci;
                        const rawVal = parsedGrid.rows[ri]?.[ci];
                        const isNum = typeof rawVal === "number";

                        if (isFormulaCell) {
                          return (
                            <td
                              key={ci}
                              className="border-r border-[#93c5fd] bg-[#eff6ff] px-3 py-1.5 last:border-r-0 ring-1 ring-inset ring-[#3b82f6]/50"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <span className="font-mono-data text-[12.5px] font-semibold tabular-nums text-[#1d4ed8]">
                                  {parsedGrid.evalResult.ok &&
                                  parsedGrid.evalResult.value !== null
                                    ? formatCalcNumber(parsedGrid.evalResult.value)
                                    : parsedGrid.evalResult.error || "—"}
                                </span>
                                <span className="font-mono-data rounded border border-[#bfdbfe] bg-white px-1 py-[1px] text-[9.5px] font-medium text-[#1d4ed8]">
                                  fx {formulaExpr.trim()}
                                </span>
                              </div>
                            </td>
                          );
                        }

                        return (
                          <td
                            key={ci}
                            className={`border-r border-[#e4e4e7] px-3 py-2 last:border-r-0 ${
                              isNum
                                ? "font-mono-data text-right tabular-nums text-[#09090b]"
                                : ri === 0
                                  ? "text-[#09090b]"
                                  : "text-[#27272a]"
                            }`}
                          >
                            {rawVal !== undefined && rawVal !== "" ? (
                              String(rawVal)
                            ) : (
                              <span className="text-[#a1a1aa]">—</span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex items-center justify-between border-t border-[#e4e4e7] bg-[#fafafa] px-3.5 py-1.5 font-mono-data text-[10.5px] text-[#71717a]">
              <span>
                {parsedGrid.rowCount} rows × {parsedGrid.colCount} cols
              </span>
              <span>Supports SUM, AVG, MIN, MAX, +, −, ×, ÷</span>
            </div>
          </section>
        </div>
      )}

      {/* DECK (.pptx) — Smart Split Studio with Compact Slide Outline Stack */}
      {tab === "pptx" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_1.1fr]">
          <form
            onSubmit={onSubmitPptx}
            className="surface-card space-y-3.5 rounded-xl border border-[#e4e4e7] bg-white p-5"
          >
            <Field label="Deck title">
              <input
                disabled={isReviewer}
                value={deckTitle}
                onChange={(e) => setDeckTitle(e.target.value)}
                className={INPUT_CLS}
              />
            </Field>
            <Field label="Subtitle">
              <input
                disabled={isReviewer}
                value={deckSubtitle}
                onChange={(e) => setDeckSubtitle(e.target.value)}
                className={INPUT_CLS}
              />
            </Field>
            <Field label="Executive summary bullets (one per line)">
              <textarea
                rows={5}
                disabled={isReviewer}
                value={deckBullets}
                onChange={(e) => setDeckBullets(e.target.value)}
                className={INPUT_CLS}
              />
            </Field>
            <button
              type="submit"
              disabled={isReviewer || busy}
              className="btn-press btn-primary rounded-md px-4 py-2 text-[12.5px] font-medium"
            >
              {busy ? "Generating…" : "Generate .pptx"}
            </button>
          </form>

          <section className="surface-card flex flex-col overflow-hidden rounded-xl border border-[#e4e4e7] bg-white">
            <div className="flex h-9 items-center justify-between border-b border-[#252a34] bg-[#0f1115] px-3.5">
              <div className="flex items-center gap-2">
                <PresentationIcon className="h-3.5 w-3.5 text-[#c084fc]" />
                <span className="font-mono-data text-[10.5px] font-semibold tracking-[0.06em] text-[#e5e7eb]">
                  SLIDE OUTLINE
                </span>
              </div>
              <span className="font-mono-data text-[10.5px] text-[#94a3b8]">
                2 slides · 16:9
              </span>
            </div>

            <div className="flex-1 space-y-3 p-4">
              {/* Slide 01 */}
              <div className="overflow-hidden rounded-lg border border-[#e4e4e7] bg-white">
                <div className="flex items-center justify-between border-b border-[#e4e4e7] bg-[#fafafa] px-3 py-1.5">
                  <div className="flex items-center gap-2">
                    <span className="font-mono-data rounded bg-[#09090b] px-1.5 py-0.5 text-[10px] font-semibold text-white">
                      01
                    </span>
                    <span className="text-[12px] font-semibold text-[#09090b]">
                      {deckTitle.trim() || "Untitled Deck"}
                    </span>
                  </div>
                  <Badge tone="blue">{deckBulletList.length} bullets</Badge>
                </div>
                <div className="space-y-2 p-3">
                  <div className="text-[11.5px] text-[#71717a]">
                    {deckSubtitle.trim() || "No subtitle"}
                  </div>
                  <div className="border-t border-[#f4f4f5] pt-2">
                    <div className="mb-1.5 font-mono-data text-[10px] font-semibold tracking-[0.05em] text-[#71717a]">
                      EXECUTIVE SUMMARY
                    </div>
                    <ul className="space-y-1 text-[12.5px] text-[#27272a]">
                      {deckBulletList.length === 0 ? (
                        <li className="text-[#71717a]">No bullets defined.</li>
                      ) : (
                        deckBulletList.map((b, i) => (
                          <li key={i} className="flex items-start gap-2">
                            <span
                              aria-hidden="true"
                              className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[#3f3f46]"
                            />
                            <span>{b}</span>
                          </li>
                        ))
                      )}
                    </ul>
                  </div>
                </div>
              </div>

              {/* Slide 02 */}
              <div className="overflow-hidden rounded-lg border border-[#e4e4e7] bg-white">
                <div className="flex items-center justify-between border-b border-[#e4e4e7] bg-[#fafafa] px-3 py-1.5">
                  <div className="flex items-center gap-2">
                    <span className="font-mono-data rounded bg-[#f4f4f5] px-1.5 py-0.5 text-[10px] font-semibold text-[#52525b]">
                      02
                    </span>
                    <span className="text-[12px] font-semibold text-[#09090b]">
                      Recommendation &amp; Archive Seal
                    </span>
                  </div>
                  <Badge tone="neutral">Auto-appended</Badge>
                </div>
                <ul className="space-y-1 p-3 text-[12.5px] text-[#52525b]">
                  <li className="flex items-start gap-2">
                    <span
                      aria-hidden="true"
                      className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[#71717a]"
                    />
                    <span>Maintain zero-egress on-premise AI workflow</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span
                      aria-hidden="true"
                      className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[#71717a]"
                    />
                    <span>Archive sealed deliverable with SHA-256 checksum</span>
                  </li>
                </ul>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* Shared SHA-256 Sealed Output Bar */}
      {tab !== "sandbox" && deliverableResult && (
        <section className="surface-card overflow-hidden rounded-xl border border-[#e4e4e7] bg-white">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge tone={deliverableResult.status === "ok" ? "green" : "red"} dot>
                {deliverableResult.status === "ok" ? "Generated" : "Error"}
              </Badge>
              {qaBadge && (
                <Badge tone={qaBadge.tone} dot>
                  {qaBadge.label}
                </Badge>
              )}
              {artifactPath && (
                <span className="font-mono-data truncate text-[12px] font-medium text-[#09090b]">
                  {artifactPath}
                </span>
              )}
              {artifactSha && (
                <button
                  type="button"
                  onClick={() => void copyText(artifactSha, "sha")}
                  title={artifactSha}
                  className="btn-press font-mono-data inline-flex items-center gap-1.5 rounded-md border border-[#252a34] bg-[#0f1115] px-2 py-0.5 text-[11px] text-[#e5e7eb] hover:bg-[#1c202a]"
                >
                  {copiedKey === "sha" ? (
                    <>
                      <CheckIcon className="h-3 w-3 text-[#86efac]" />
                      <span className="text-[#86efac]">Copied</span>
                    </>
                  ) : (
                    <>
                      <CopyIcon className="h-3 w-3 text-[#94a3b8]" />
                      <span className="text-[#94a3b8]">SHA-256</span>
                      <span>{artifactSha.slice(0, 12)}…</span>
                    </>
                  )}
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {artifactPath?.endsWith(".xlsx") && (
                <button
                  type="button"
                  disabled={isReviewer || busy}
                  onClick={() => void handleVerifyWorkbook(artifactPath)}
                  className="btn-press btn-secondary rounded-md border-[#e4e4e7] bg-white px-2.5 py-1 text-[12px] font-medium text-[#27272a] hover:bg-[#f1f1f3]"
                >
                  Verify Workbook
                </button>
              )}
              {artifactPath && (
                <button
                  type="button"
                  disabled={isReviewer || busy || qaBusy}
                  onClick={() => void handleVerifyQa(artifactPath)}
                  className="btn-press btn-secondary inline-flex items-center gap-1 rounded-md border-[#e4e4e7] bg-white px-2.5 py-1 text-[12px] font-medium text-[#27272a] hover:bg-[#f1f1f3] disabled:opacity-45"
                >
                  <ShieldIcon className="h-3.5 w-3.5 text-[#52525b]" />
                  <span>{qaBusy ? "Verifying…" : "Verify QA"}</span>
                </button>
              )}
              {artifactPath && (
                <button
                  type="button"
                  onClick={() => {
                    const rel = artifactPath.replace(/^artifacts\//, "");
                    void downloadArtifact(
                      session.token,
                      rel,
                      rel.split("/").pop() || "artifact",
                    ).catch((err) =>
                      setError(err instanceof Error ? err.message : "Download failed."),
                    );
                  }}
                  className="btn-press btn-primary inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium"
                >
                  <DownloadIcon className="h-3.5 w-3.5" />
                  <span>Download</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowRawJson((v) => !v)}
                className="btn-press inline-flex items-center gap-1 rounded-md border border-[#252a34] bg-[#0f1115] px-2.5 py-1 font-mono-data text-[11px] font-medium text-[#cbd5e1] hover:bg-[#1c202a]"
              >
                {showRawJson ? (
                  <ChevronUpIcon className="h-3 w-3" />
                ) : (
                  <ChevronDownIcon className="h-3 w-3" />
                )}
                <span>JSON</span>
              </button>
            </div>
          </div>

          {qaCheck && (
            <div className="border-t border-[#252a34] bg-[#0b0d11] px-4 py-3">
              <div
                className={`mb-1.5 font-mono-data text-[10px] font-semibold tracking-[0.06em] ${
                  qaMode === "libreoffice_verified"
                    ? "text-[#86efac]"
                    : qaMode === "structural_only"
                      ? "text-[#fcd34d]"
                      : "text-[#94a3b8]"
                }`}
              >
                QA VERIFICATION
                {qaBadge ? ` · ${qaBadge.label.toUpperCase()}` : ""}
              </div>
              <pre
                className={`font-mono-data overflow-x-auto text-[11.5px] leading-relaxed ${
                  qaMode === "libreoffice_verified"
                    ? "text-[#86efac]"
                    : qaMode === "structural_only"
                      ? "text-[#fcd34d]"
                      : "text-[#cbd5e1]"
                }`}
              >
                {JSON.stringify(qaCheck, null, 2)}
              </pre>
            </div>
          )}

          {workbookCheck && (
            <div className="border-t border-[#252a34] bg-[#0b0d11] px-4 py-3">
              <div className="mb-1.5 font-mono-data text-[10px] font-semibold tracking-[0.06em] text-[#86efac]">
                WORKBOOK VERIFICATION
              </div>
              <pre className="font-mono-data overflow-x-auto text-[11.5px] leading-relaxed text-[#86efac]">
                {JSON.stringify(workbookCheck, null, 2)}
              </pre>
            </div>
          )}

          {showRawJson && (
            <div className="border-t border-[#252a34] bg-[#0b0d11] px-4 py-3">
              <div className="mb-1.5 font-mono-data text-[10px] font-semibold tracking-[0.06em] text-[#94a3b8]">
                RAW RESPONSE
              </div>
              <pre className="font-mono-data overflow-x-auto text-[11.5px] leading-relaxed text-[#cbd5e1]">
                {JSON.stringify(deliverableResult, null, 2)}
              </pre>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
