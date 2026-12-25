import type { ReactNode } from "react";

export type BadgeTone = "neutral" | "green" | "blue" | "yellow" | "red";
export type BadgeSize = "sm" | "md";

const TONE_STYLES: Record<BadgeTone, string> = {
  neutral:
    "bg-[var(--surface-subtle)] text-[var(--ink-muted)] border-[var(--border)]",
  green:
    "bg-[var(--pastel-green-bg)] text-[var(--pastel-green-ink)] border-[var(--pastel-green-border)]",
  blue:
    "bg-[var(--pastel-blue-bg)] text-[var(--pastel-blue-ink)] border-[var(--pastel-blue-border)]",
  yellow:
    "bg-[var(--pastel-yellow-bg)] text-[var(--pastel-yellow-ink)] border-[var(--pastel-yellow-border)]",
  red:
    "bg-[var(--pastel-red-bg)] text-[var(--pastel-red-ink)] border-[var(--pastel-red-border)]",
};

const DOT_STYLES: Record<BadgeTone, string> = {
  neutral: "bg-[var(--ink-faint)]",
  green: "bg-[var(--pastel-green-ink)]",
  blue: "bg-[var(--pastel-blue-ink)]",
  yellow: "bg-[var(--pastel-yellow-ink)]",
  red: "bg-[var(--pastel-red-ink)]",
};

const SIZE_STYLES: Record<BadgeSize, string> = {
  sm: "px-1.5 py-[2px] text-[11px] leading-[1.2] tracking-[-0.005em]",
  md: "px-2 py-0.5 text-[11.5px] leading-[1.35] tracking-[-0.005em]",
};

interface BadgeProps {
  tone?: BadgeTone;
  size?: BadgeSize;
  dot?: boolean;
  pulse?: boolean;
  title?: string;
  children: ReactNode;
  className?: string;
}

export function Badge({
  tone = "neutral",
  size = "sm",
  dot = false,
  pulse = false,
  title,
  children,
  className = "",
}: BadgeProps) {
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1.5 rounded-md border font-medium whitespace-nowrap shadow-[inset_0_1px_0_rgba(255,255,255,0.65)] ${SIZE_STYLES[size]} ${TONE_STYLES[tone]} ${className}`}
    >
      {dot && (
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_STYLES[tone]} ${
            pulse ? "animate-soft-pulse" : ""
          }`}
        />
      )}
      {children}
    </span>
  );
}
