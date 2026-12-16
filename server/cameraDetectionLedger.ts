import { PlatformLocalLedgerStore, PlatformNativeEvidenceInboxStore, PlatformNativeObservationInboxLatestStore, readLocalLedger } from './localCupLedgerStorage';
import { readLatestConfirmedObservationInbox } from './nativeObservationInboxLatest';
import { NativeObservationInboxError } from './nativeObservationInbox';
import { localLedgerFailureDiagnostic, type LocalLedgerFailureDiagnostic } from './localLedgerRouteErrors';

type Scope = { storeId: number; deviceId: string; businessDate: string; timeZone: string };
type LegacyView = NonNullable<Awaited<ReturnType<typeof readLocalLedger>>>;
type InboxView = NonNullable<Awaited<ReturnType<typeof readLatestConfirmedObservationInbox>>>;
type Dependencies = {
  readInbox?: (scope: Scope) => Promise<InboxView | null>;
  readLegacy?: (scope: Scope) => Promise<LegacyView | null>;
  now?: () => Date;
};
export type CameraDetectionDiagnostic = {
  inbox?: LocalLedgerFailureDiagnostic;
  legacy?: LocalLedgerFailureDiagnostic;
};

/** Stores only allowlisted diagnostics, never the original private exception. */
export class CameraDetectionUnavailableError extends Error {
  constructor(message: 'camera_inbox_unverifiable' | 'camera_legacy_unverifiable', readonly diagnostic: CameraDetectionDiagnostic) {
    super(message);
    this.name = 'CameraDetectionUnavailableError';
  }
}

function safeDiagnostic(error: unknown): LocalLedgerFailureDiagnostic {
  const direct = localLedgerFailureDiagnostic(error);
  if (direct.blockerCode !== 'unclassified_failure' || !(error instanceof NativeObservationInboxError)) return direct;
  // Inbox readers deliberately wrap storage exceptions in a fixed message and
  // a safe suffix. Recover that original stage/status, not arbitrary error text.
  const wrapped = / \[stage=([a-z_]+); blocker=([a-z_]+)(?:; upstream_status=(\d{3}))?\]$/.exec(error.message);
  if (wrapped) {
    const [, stage, blocker, status] = wrapped;
    const candidates = [new Error(blocker), new Error(`${blocker}_${status}`)];
    const named = { schema_validation_failed: 'ZodError', json_decode_failed: 'SyntaxError', request_interrupted: 'AbortError' };
    if (Object.hasOwn(named, blocker)) candidates.push(Object.assign(new Error(), { name: named[blocker as keyof typeof named] }));
    if (blocker === 'storage_signed_url_request_failed' && status) candidates.push(new Error(`Storage signed URL failed (${status}):`));
    for (const candidate of candidates) {
      const safe = localLedgerFailureDiagnostic(candidate);
      if (safe.blockerCode === blocker && safe.stage === stage && safe.blockerCode !== 'unclassified_failure') {
        if (status && Number(status) >= 100 && Number(status) <= 599) safe.upstreamStatus = Number(status);
        return safe;
      }
    }
  }
  const fixed: Record<string, LocalLedgerFailureDiagnostic> = {
    'Stored latest observation inbox index is invalid': { stage: 'stored_validation', blockerCode: 'camera_inbox_index_invalid' },
    'Stored latest observation inbox index time is invalid': { stage: 'stored_validation', blockerCode: 'camera_inbox_index_invalid' },
    'Latest observation inbox index scope conflicts': { stage: 'stored_validation', blockerCode: 'camera_inbox_scope_conflict' },
    'Latest observation inbox index identity missing or weak': { stage: 'object_get', blockerCode: 'camera_inbox_index_identity_unverifiable' },
    'Latest observation inbox original revision is missing': { stage: 'stored_validation', blockerCode: 'camera_inbox_revision_missing' },
    'Stored observation inbox object is invalid; no receipt confirmed': { stage: 'stored_validation', blockerCode: 'camera_inbox_revision_invalid' },
    'Latest observation inbox index changed during bounded confirmation': { stage: 'object_get', blockerCode: 'camera_inbox_index_unstable' },
    'Latest observation inbox index disappeared during confirmation': { stage: 'object_get', blockerCode: 'camera_inbox_index_unstable' },
  };
  return Object.hasOwn(fixed, error.message) ? { ...fixed[error.message] } : direct;
}

/** Select ONE complete confirmed snapshot. Never concatenate overlapping revisions,
 * read/modify a legacy fence as an inbox prerequisite, or convert unreadable storage
 * into absence. This selector performs no writes, analysis, or physical counting. */
async function selectCameraDetectionLedger(scope: Scope, dependencies: Dependencies) {
  const readInbox = dependencies.readInbox ?? ((s: Scope) => readLatestConfirmedObservationInbox(
    new PlatformNativeObservationInboxLatestStore(s.storeId), new PlatformNativeEvidenceInboxStore(s.storeId),
    { storeId: s.storeId, deviceId: s.deviceId, businessDate: s.businessDate }, s.timeZone));
  const readLegacy = dependencies.readLegacy ?? ((s: Scope) => readLocalLedger(
    new PlatformLocalLedgerStore(), s.storeId, s.deviceId, s.businessDate, s.timeZone));
  const diagnostic: CameraDetectionDiagnostic = {};
  try {
    const inbox = await readInbox(scope);
    if (inbox) return { view: { ...inbox, storeId: scope.storeId, source: 'native_evidence_inbox' as const,
      sourceAuthority: 'ingestion_only' as const, inboxAvailability: 'received' as const,
      lastReadAt: (dependencies.now ?? (() => new Date()))().toISOString() }, diagnostic };
  } catch (error) { diagnostic.inbox = safeDiagnostic(error); }
  let legacy: LegacyView | null;
  try { legacy = await readLegacy(scope); }
  catch (error) {
    diagnostic.legacy = safeDiagnostic(error);
    throw new CameraDetectionUnavailableError(diagnostic.inbox ? 'camera_inbox_unverifiable' : 'camera_legacy_unverifiable', diagnostic);
  }
  if (!legacy) {
    if (diagnostic.inbox) throw new CameraDetectionUnavailableError('camera_inbox_unverifiable', diagnostic);
    return { view: null, diagnostic };
  }
  return { view: { ...legacy, storeId: scope.storeId, source: 'legacy' as const,
    sourceAuthority: 'native_ledger' as const, inboxAvailability: diagnostic.inbox ? 'unavailable' as const : 'absent' as const,
    lastReadAt: (dependencies.now ?? (() => new Date()))().toISOString() }, diagnostic };
}

/** Compatibility API: original view/null contract; unreadable storage still throws. */
export async function readCameraDetectionLedger(scope: Scope, dependencies: Dependencies = {}) {
  return (await selectCameraDetectionLedger(scope, dependencies)).view;
}

export type CameraDetectionStatus =
  | (NonNullable<Awaited<ReturnType<typeof readCameraDetectionLedger>>> & { availability: 'available'; diagnostic?: CameraDetectionDiagnostic })
  | { availability: 'absent' | 'unavailable'; businessDate: string; deviceId: string; lastReadAt: string; diagnostic?: CameraDetectionDiagnostic };

/** Dashboard-only read status. Auth/input checks belong to the protected router.
 * Absence requires both readers to return real null (adapter object-404); errors
 * in these optional sources are explicit status, never a query-500 or zero data. */
export async function readCameraDetectionStatus(scope: Scope, dependencies: Dependencies = {}): Promise<CameraDetectionStatus> {
  try {
    const { view, diagnostic } = await selectCameraDetectionLedger(scope, dependencies);
    if (view) return { ...view, availability: 'available', ...(diagnostic.inbox ? { diagnostic } : {}) };
    return { availability: 'absent', businessDate: scope.businessDate, deviceId: scope.deviceId,
      lastReadAt: (dependencies.now ?? (() => new Date()))().toISOString() };
  } catch (error) {
    if (!(error instanceof CameraDetectionUnavailableError)) throw error;
    return { availability: 'unavailable', businessDate: scope.businessDate, deviceId: scope.deviceId,
      lastReadAt: (dependencies.now ?? (() => new Date()))().toISOString(), diagnostic: error.diagnostic };
  }
}
