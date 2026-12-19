import React from "react";
import { CupMetricCard } from "@/components/CupMetricCard";
import { trpc } from "@/lib/trpc";
import { LIVE_CAMERA_QUERY_OPTIONS } from "@/lib/dashboardLiveState";
import { LOCAL_CAMERA_DEVICE_ID } from "@/lib/localLedgerPresentation";
import { selectConfirmedCameraData, useConfirmedCameraQueryView } from "@/lib/cameraQueryData";
import {
  cameraObservationMatchesDate,
  cameraReportMatchesScope,
  compactCameraScopeKey,
  compactCameraStatus,
} from "@/lib/compactCameraPresentation";
import { formatVisibleCupTimestamp, visibleCupSizeBreakdown, visibleCupTotal } from "@/lib/visibleCupReadingsPresentation";

export function CompactCameraPanel({
  businessDate,
  timeZone,
  isCurrentDay = true,
}: {
  businessDate: string;
  timeZone: string;
  isCurrentDay?: boolean;
}) {
  const session = trpc.auth.me.useQuery(undefined, {
    retry: false,
    refetchOnWindowFocus: true,
  });
  const storeId = session.data?.storeId;
  const input = { businessDate, deviceId: LOCAL_CAMERA_DEVICE_ID };
  const query = trpc.dashboard.visibleCupReadings.useQuery(input, {
    ...LIVE_CAMERA_QUERY_OPTIONS,
    enabled: storeId != null,
    select: selectConfirmedCameraData,
  });
  const scope = { ...input, storeId, timeZone };
  const read = useConfirmedCameraQueryView(compactCameraScopeKey(scope), query, scope);
  const report = read.data;
  const accepted = cameraReportMatchesScope(report, scope)
    && report?.authority === "visible_snapshot_only"
    && (!report.latest || cameraObservationMatchesDate(report.latest.observedAt, scope));
  const latest = accepted ? report?.latest : null;
  const delayed = Boolean(read.error || session.error || (report && !accepted));
  const status = compactCameraStatus({
    hasData: Boolean(latest),
    hasError: delayed,
    isLoading: read.status === "initial" || session.isLoading,
    isFetching: query.isFetching,
  });

  return (
    <CupMetricCard
      title={isCurrentDay ? "Copas a la vista" : "Copas en la última escena"}
      total={visibleCupTotal(latest?.visibleCups)}
      totalId="compact-visible-total"
      counts={latest ? visibleCupSizeBreakdown(latest) : null}
      includeUnknown
      detail={
        <span data-testid="compact-visible-status" role="status" aria-live="off" title={status}>
          {latest ? (
            <>
              <time dateTime={latest.observedAt}>{formatVisibleCupTimestamp(latest.observedAt, timeZone)}</time>
              {delayed ? " · Último dato confirmado" : null}
            </>
          ) : status}
        </span>
      }
    />
  );
}
