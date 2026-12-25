export interface IconProps {
  className?: string;
}

const baseProps = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  viewBox: "0 0 24 24",
  "aria-hidden": true,
};

/* --- Existing 16 icons --- */

export function MarkIcon({ className = "w-5 h-5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="4" />
      <path d="M8.5 12h7M12 8.5v7" />
    </svg>
  );
}

export function WorkbenchIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16M9 12h12" />
    </svg>
  );
}

export function ModelsIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" />
      <path d="M12 12l8-4.5M12 12v9M12 12L4 7.5" />
    </svg>
  );
}

export function AuditIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M12 3l7 3v5.5c0 4.5-3 7.8-7 9.5-4-1.7-7-5-7-9.5V6l7-3z" />
      <path d="M9 12l2 2 4-4" />
    </svg>
  );
}

export function SearchIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4 4" />
    </svg>
  );
}

export function SidebarIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16" />
    </svg>
  );
}

export function RefreshIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M20 12a8 8 0 1 1-2.3-5.6L20 8.5" />
      <path d="M20 4v4.5h-4.5" />
    </svg>
  );
}

export function LogoutIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3" />
      <path d="M10 16l-4-4 4-4M6 12h10" />
    </svg>
  );
}

export function ArrowUpIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M12 19V5M6 11l6-6 6 6" />
    </svg>
  );
}

export function CheckIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M5 12.5l4.2 4.2L19 7" />
    </svg>
  );
}

export function CloseIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

export function DownloadIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M12 4v11M7.5 11.5L12 16l4.5-4.5M4.5 19.5h15" />
    </svg>
  );
}

export function ImageIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="M21 15.5l-5-5-9 9" />
    </svg>
  );
}

export function KnowledgeIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21.5v-16z" />
      <path d="M8 7h8M8 11h6" />
    </svg>
  );
}

export function SandboxIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M8 9.5l3 2.5-3 2.5M13 14.5h3.5" />
    </svg>
  );
}

export function ScanIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2" />
      <path d="M7 12h10" />
    </svg>
  );
}

/* --- New 21 icons --- */

export function CopyIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

export function TrashIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M4 7h16M9 7V4.5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1V7" />
      <path d="M6.5 7l.8 12a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4l.8-12" />
      <path d="M10.5 11.5v5M13.5 11.5v5" />
    </svg>
  );
}

export function ChevronRightIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

export function ChevronDownIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

export function ChevronUpIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M6 15l6-6 6 6" />
    </svg>
  );
}

export function SparkIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M12 3l1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3L12 3z" />
    </svg>
  );
}

export function PanelRightIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M15 4v16" />
    </svg>
  );
}

export function ShieldIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M12 3l7 3v5.5c0 4.5-3 7.8-7 9.5-4-1.7-7-5-7-9.5V6l7-3z" />
    </svg>
  );
}

export function TerminalIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M5 7l5 5-5 5M12 17h7" />
    </svg>
  );
}

export function FileTextIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </svg>
  );
}

export function TableIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 10h18M9 10v10M15 10v10" />
    </svg>
  );
}

export function PresentationIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M12 16v4M8 20h8M8 11l2.5-2.5L13 11l3-3" />
    </svg>
  );
}

export function CpuIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <rect x="9.5" y="9.5" width="5" height="5" rx="0.5" />
      <path d="M9 2.5V6M15 2.5V6M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5" />
    </svg>
  );
}

export function LinkIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M10 14a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7L11.5 6.8" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-2.8 2.8a4 4 0 0 0 5.7 5.7l1.3-1.3" />
    </svg>
  );
}

export function UploadIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M12 15V4M7.5 8.5L12 4l4.5 4.5" />
      <path d="M4 16.5v1.5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1.5" />
    </svg>
  );
}

export function StopIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  );
}

export function UndoIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M4 9h10a5 5 0 0 1 0 10H9" />
      <path d="M8 5L4 9l4 4" />
    </svg>
  );
}

export function LockIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7.5a4 4 0 0 1 8 0V11" />
    </svg>
  );
}

export function MenuIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </svg>
  );
}

export function PlusIcon({ className = "w-4 h-4" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function ExternalArrowIcon({ className = "w-3.5 h-3.5" }: IconProps) {
  return (
    <svg {...baseProps} className={className}>
      <path d="M7 17L17 7M9 7h8v8" />
    </svg>
  );
}
