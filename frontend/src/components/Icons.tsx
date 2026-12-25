interface IconProps {
  className?: string;
}

const baseProps = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.6,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  viewBox: "0 0 24 24",
  "aria-hidden": true,
};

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
