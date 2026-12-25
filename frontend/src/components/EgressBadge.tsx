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
      ? `Air-gap verified · ${status.allowed_local_calls} local allowed · ${status.blocked_attempts} blocked · 0 external`
      : `Egress alert · ${externalCalls} external · ${status.blocked_attempts} blocked · ${status.allowed_local_calls} local allowed`
    : "Monitoring local daemon network boundary";

  const label = compact
    ? zeroEgress
      ? "0 Ext"
      : `${externalCalls} Ext`
    : zeroEgress
      ? "Zero Egress · 0 Ext"
      : `Egress Alert · ${externalCalls}`;

  return (
    <Badge
      tone={zeroEgress ? "green" : "red"}
      title={tooltip}
      className="select-none"
    >
      <span className="relative flex h-1.5 w-1.5 shrink-0" aria-hidden="true">
        <span
          className={`animate-soft-pulse absolute inline-flex h-full w-full rounded-full ${
            zeroEgress ? "bg-[#23533a]/45" : "bg-[#8c2624]/60"
          }`}
        />
        <span
          className={`relative inline-flex h-1.5 w-1.5 rounded-full ${
            zeroEgress ? "bg-[#23533a]" : "bg-[#8c2624]"
          }`}
        />
      </span>
      <span aria-label={tooltip}>{label}</span>
    </Badge>
  );
}
