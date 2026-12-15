import { PlatformLocalLedgerStore, PlatformNativeEvidenceInboxStore, PlatformNativeObservationInboxLatestStore, readLocalLedger } from './localCupLedgerStorage';
import { readLatestConfirmedObservationInbox } from './nativeObservationInboxLatest';

type Scope = { storeId: number; deviceId: string; businessDate: string; timeZone: string };
type LegacyView = NonNullable<Awaited<ReturnType<typeof readLocalLedger>>>;
type InboxView = NonNullable<Awaited<ReturnType<typeof readLatestConfirmedObservationInbox>>>;
type Dependencies = {
  readInbox?: (scope: Scope) => Promise<InboxView | null>;
  readLegacy?: (scope: Scope) => Promise<LegacyView | null>;
  now?: () => Date;
};
/** Select ONE complete confirmed snapshot. Never concatenate overlapping revisions,
 * read/modify a legacy fence as an inbox prerequisite, or convert unreadable storage
 * into absence. This selector performs no writes, analysis, or physical counting. */
export async function readCameraDetectionLedger(scope: Scope, dependencies: Dependencies = {}) {
  const readInbox = dependencies.readInbox ?? ((s: Scope) => readLatestConfirmedObservationInbox(
    new PlatformNativeObservationInboxLatestStore(s.storeId), new PlatformNativeEvidenceInboxStore(s.storeId),
    { storeId: s.storeId, deviceId: s.deviceId, businessDate: s.businessDate }, s.timeZone));
  const readLegacy = dependencies.readLegacy ?? ((s: Scope) => readLocalLedger(
    new PlatformLocalLedgerStore(), s.storeId, s.deviceId, s.businessDate, s.timeZone));
  let inboxUnavailable = false;
  try {
    const inbox = await readInbox(scope);
    if (inbox) return { ...inbox, storeId: scope.storeId, source: 'native_evidence_inbox' as const,
      sourceAuthority: 'ingestion_only' as const, inboxAvailability: 'received' as const,
      lastReadAt: (dependencies.now ?? (() => new Date()))().toISOString() };
  } catch { inboxUnavailable = true; }
  const legacy = await readLegacy(scope);
  if (!legacy) {
    if (inboxUnavailable) throw new Error('camera_inbox_unverifiable');
    return null;
  }
  return { ...legacy, storeId: scope.storeId, source: 'legacy' as const,
    sourceAuthority: 'native_ledger' as const, inboxAvailability: inboxUnavailable ? 'unavailable' as const : 'absent' as const,
    lastReadAt: (dependencies.now ?? (() => new Date()))().toISOString() };
}
