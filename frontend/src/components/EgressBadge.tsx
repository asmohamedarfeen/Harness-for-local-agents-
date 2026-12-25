import type { NetworkStatus } from "../types/api";
import { Badge } from "./Badge";

interface EgressBadgeProps {
  status: NetworkStatus | null;
  compact?: boolean;
}

export function EgressBadge({ status, compact = false }: EgressBadgeProps) {
  const externalCalls = status?.external_calls ?? 0;
  const zeroEgress = externalCalls === 0;

  const tooltip = status
    ? zeroEgress
      ? `Zero egress · ${status.allowed_local_calls} local allowed · ${status.blocked_attempts} blocked · 0 external`
      : `Egress alert · ${externalCalls} external · ${status.blocked_attempts} blocked · ${status.allowed_local_calls} local allowed`
    : "Monitoring local network boundary";

  const label = compact
    ? zeroEgress
      ? "0 Ext"
      : `${externalCalls} Ext`
    : zeroEgress
      ? "Zero Egress"
      : `Egress Alert (${externalCalls})`;

  return (
    <Badge
      tone={zeroEgress ? "green" : "red"}
      title={tooltip}
      className="rounded-full px-2 py-[3px] select-none"
    >
      <span
        aria-hidden="true"
        className={`h-1.5 w-1.5 shrink-0 rounded-full ring-2 ${
          zeroEgress
            ? "bg-[#166534] ring-[#166534]/15"
            : "animate-soft-pulse bg-[#991b1b] ring-[#991b1b]/20"
        }`}
      />
      <span aria-label={tooltip} className="font-mono-data text-[10.5px]">
        {label}
      </span>
    </Badge>
  );
}
