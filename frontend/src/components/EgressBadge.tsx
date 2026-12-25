import type { NetworkStatus } from "../types/api";
import { Badge } from "./Badge";

interface EgressBadgeProps {
  status: NetworkStatus | null;
  compact?: boolean;
}

export function EgressBadge({ status, compact = false }: EgressBadgeProps) {
  const externalCalls = status?.external_calls ?? 0;
  const zeroEgress = externalCalls === 0;

  return (
    <Badge tone={zeroEgress ? "green" : "red"}>
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          zeroEgress ? "bg-[#346538]" : "bg-[#9f2f2d]"
        }`}
      />
      {compact
        ? zeroEgress
          ? "0 Ext"
          : `${externalCalls} Ext`
        : zeroEgress
          ? "Zero Egress · 0 Ext"
          : `Egress Alert · ${externalCalls}`}
    </Badge>
  );
}
