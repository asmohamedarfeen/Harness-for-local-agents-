import type { ReactNode } from "react";

export type BadgeTone = "neutral" | "green" | "blue" | "yellow" | "red";

const TONE_STYLES: Record<BadgeTone, string> = {
  neutral: "bg-[#f4f3ef] text-[#55544f] border-[#eaeaea]",
  green: "bg-[#edf3ec] text-[#346538] border-[#dce7da]",
  blue: "bg-[#e1f3fe] text-[#1f6c9f] border-[#cbe6f9]",
  yellow: "bg-[#fbf3db] text-[#956400] border-[#efe2ba]",
  red: "bg-[#fdebeb] text-[#9f2f2d] border-[#f4d4d4]",
};

interface BadgeProps {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
}

export function Badge({ tone = "neutral", children, className = "" }: BadgeProps) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.06em] whitespace-nowrap ${TONE_STYLES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}
