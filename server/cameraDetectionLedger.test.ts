import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CameraDetectionUnavailableError, readCameraDetectionLedger, readCameraDetectionStatus } from './cameraDetectionLedger';
import { hashText, LOCAL_LEDGER_PROTOCOL, type LocalObservation } from './localCupLedger';
import { LedgerStorageError, PlatformLocalLedgerStore, PlatformNativeEvidenceInboxStore, PlatformNativeObservationInboxLatestStore, type BlobRead } from './localCupLedgerStorage';
import { NATIVE_OBSERVATION_INBOX_PROTOCOL } from './nativeObservationInbox';
import { confirmedObservationInboxLatestKey, NATIVE_OBSERVATION_INBOX_LATEST_PROTOCOL } from './nativeObservationInboxLatest';
vi.mock('./storage', () => ({ storageGetSignedUrl: () => { throw Error('platform_storage_forbidden'); } }));
vi.mock('./_core/env', () => ({ ENV: {} }));
beforeEach(() => vi.stubGlobal('fetch', vi.fn(() => { throw Error('network_forbidden'); })));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const scope = { storeId: 1, deviceId: '00000000-0000-4000-8000-000000000001', businessDate: '2026-01-20', timeZone: 'America/Mazatlan' };
const now = () => new Date('2026-01-21T02:05:00Z');
const view = { businessDate: scope.businessDate, deviceId: scope.deviceId, sequence: 3, documentSha256: 'a'.repeat(64),
  receivedAt: '2026-01-21T02:00:00Z', records: [{ id: 'b'.repeat(64), size: 'unknown' }], sizeBreakdown: { chico: 0, mediano: 0, pint: 0, litro: 0, unknown: 1 } } as never;
describe('Cámara selects one confirmed detector snapshot', () => {
  it('prefers inbox without touching a held or unreadable legacy ledger', async () => {
    const readLegacy = vi.fn(async () => { throw Error('legacy_fenced'); });
    const readInbox = vi.fn(async () => view);
    const result = await readCameraDetectionLedger(scope, { readInbox, readLegacy, now });
    expect(result).toMatchObject({ sequence: 3, source: 'native_evidence_inbox', sourceAuthority: 'ingestion_only', inboxAvailability: 'received', lastReadAt: now().toISOString() });
    expect(readInbox).toHaveBeenCalledWith(scope); expect(readLegacy).not.toHaveBeenCalled();
  });
  it('preserves unknown and returns one record on repeated reads, no accumulation', async () => {
    const deps = { readInbox: async () => view, now };
    const a = await readCameraDetectionLedger(scope, deps); const b = await readCameraDetectionLedger(scope, deps);
    expect(a).toEqual(b); expect(a?.records).toHaveLength(1); expect(a?.sizeBreakdown.unknown).toBe(1);
  });
  it('labels legacy fallback only after true inbox absence', async () => {
    const result = await readCameraDetectionLedger(scope, { readInbox: async () => null, readLegacy: async () => view, now });
    expect(result).toMatchObject({ source: 'legacy', inboxAvailability: 'absent' });
  });
  it('does not call an unreadable inbox absent, even with legacy fallback', async () => {
    const result = await readCameraDetectionLedger(scope, { readInbox: async () => { throw Error('403'); }, readLegacy: async () => view, now });
    expect(result).toMatchObject({ source: 'legacy', inboxAvailability: 'unavailable' });
  });
  it('does not turn missing/unreadable sources into zero data', async () => {
    await expect(readCameraDetectionLedger(scope, { readInbox: async () => { throw Error('403'); }, readLegacy: async () => null })).rejects.toThrow('camera_inbox_unverifiable');
    await expect(readCameraDetectionLedger(scope, { readInbox: async () => null, readLegacy: async () => null })).resolves.toBeNull();
  });
  it('passes the authenticated store, device, local date and timezone to both readers', async () => {
    const scoped = { ...scope, storeId: 2, timeZone: 'America/Los_Angeles' };
    const readInbox = vi.fn(async () => null); const readLegacy = vi.fn(async () => view);
    const result = await readCameraDetectionLedger(scoped, { readInbox, readLegacy, now });
    expect(readInbox).toHaveBeenCalledWith(scoped); expect(readLegacy).toHaveBeenCalledWith(scoped); expect(result?.storeId).toBe(2);
  });
});

describe('explicit camera read availability without changing the compatibility API', () => {
  const denied = () => new LedgerStorageError('ledger_storage_read_failed_403', 'object_get', 403);
  const get403 = { stage: 'object_get', blockerCode: 'ledger_storage_read_failed', upstreamStatus: 403 };
  it('returns absent only when both sources return actual null, never an empty ledger', async () => {
    const readInbox = vi.fn(async () => null), readLegacy = vi.fn(async () => null);
    expect(await readCameraDetectionStatus(scope, { readInbox, readLegacy, now })).toEqual({
      availability: 'absent', businessDate: scope.businessDate, deviceId: scope.deviceId, lastReadAt: now().toISOString(),
    });
    expect(readInbox).toHaveBeenCalledOnce(); expect(readLegacy).toHaveBeenCalledOnce();
  });
  it('keeps inbox403 and legacy403 separately, without query failure or fabricated counts', async () => {
    const deps = { readInbox: async () => { throw denied(); }, readLegacy: async () => { throw denied(); }, now };
    const status = await readCameraDetectionStatus(scope, deps);
    expect(status).toEqual({ availability: 'unavailable', businessDate: scope.businessDate, deviceId: scope.deviceId,
      lastReadAt: now().toISOString(), diagnostic: { inbox: get403, legacy: get403 } });
    expect(status).not.toHaveProperty('records'); expect(status).not.toHaveProperty('sizeBreakdown');
    await expect(readCameraDetectionLedger(scope, deps)).rejects.toBeInstanceOf(CameraDetectionUnavailableError);
    await expect(readCameraDetectionLedger(scope, deps)).rejects.toMatchObject({ diagnostic: { inbox: get403, legacy: get403 } });
  });
  it('does not confuse inbox403 plus legacy404 with absence', async () => {
    expect(await readCameraDetectionStatus(scope, { readInbox: async () => { throw denied(); }, readLegacy: async () => null, now }))
      .toMatchObject({ availability: 'unavailable', diagnostic: { inbox: get403 } });
  });
  it('distinguishes legacy permission failure after confirmed index absence', async () => {
    expect(await readCameraDetectionStatus(scope, { readInbox: async () => null, readLegacy: async () => { throw Error('Storage signed URL failed (403): SECRET https://private.invalid/?key=PRIVATE'); }, now }))
      .toMatchObject({ availability: 'unavailable', diagnostic: { legacy: { stage: 'presign_get', blockerCode: 'storage_signed_url_request_failed', upstreamStatus: 403 } } });
  });
  it('preserves fallback warning and original values without claiming latest inbox', async () => {
    const status = await readCameraDetectionStatus(scope, { readInbox: async () => { throw denied(); }, readLegacy: async () => view, now });
    expect(status).toMatchObject({ availability: 'available', source: 'legacy', inboxAvailability: 'unavailable',
      sizeBreakdown: { unknown: 1 }, diagnostic: { inbox: get403 } });
  });
  it.each(['native_rebind_ledger_fenced', 'native_rebind_ledger_cancelled'])('keeps hold/quarantine %s explicit and read only', async blockerCode => {
    const status = await readCameraDetectionStatus(scope, { readInbox: async () => null, readLegacy: async () => { throw Error(blockerCode); }, now });
    expect(status).toMatchObject({ availability: 'unavailable', diagnostic: { legacy: { stage: 'object_fence', blockerCode } } });
  });
  it.each([Error('https://private.invalid/object?token=SECRET'), Error('constructor'), { stage: 'object_get', status: 403, message: 'SECRET' }])('drops arbitrary exception contents %j', async error => {
    const status = await readCameraDetectionStatus(scope, { readInbox: async () => { throw error; }, readLegacy: async () => null, now });
    expect(status).toMatchObject({ availability: 'unavailable', diagnostic: { inbox: { stage: 'unknown', blockerCode: 'unclassified_failure' } } });
    expect(JSON.stringify(status)).not.toMatch(/SECRET|https:|token=|constructor|stack/);
  });
});

/** Reproduce the Dec-14 control through the REAL index/revision parser with
 * original-shape bytes in memory. No fixture path, credentials or live writes. */
function control14InboxMock() {
  const controlScope = { ...scope, deviceId: '38395f07-90c9-4ab4-a47e-a8881a3498fb', businessDate: '2026-12-14' };
  const row: LocalObservation = {
    schema: 'ojala_local_cup_observation_v1', deviceId: controlScope.deviceId, cameraName: 'handoff',
    sourceEventId: 'control14dicseq16acuse', observationId: hashText(`${controlScope.deviceId}/handoff/control14dicseq16acuse`),
    businessDate: controlScope.businessDate, startedAt: '2026-12-15T02:00:00Z', endedAt: null,
    detectorModelSha256: 'a'.repeat(64), detectorScore: 0.8, targetBox: [0.4, 0.5, 0.08, 0.1],
    enteredHandoffZone: true, sourceFalsePositive: false, verification: 'detector_track_only', size: 'unknown',
    sizeBasis: 'local_model_has_no_size_classes', physicalDeliveryConfirmed: false, salesCreated: false,
    sameFrameEvidence: null, sourceDetectorModelHash: null, sourceDetectorType: 'openvino',
  };
  const payloadJson = JSON.stringify(row);
  const documentJson = JSON.stringify({ schemaVersion: 1, protocol: LOCAL_LEDGER_PROTOCOL, deviceId: controlScope.deviceId,
    cameraName: 'handoff', businessDate: controlScope.businessDate, records: [{ revision: 1, payloadJson, payloadSha256: hashText(payloadJson) }] });
  const identity = { storeId: 1, deviceId: controlScope.deviceId, businessDate: controlScope.businessDate, sequence: 16, documentSha256: hashText(documentJson) };
  const receivedAt = '2026-12-15T02:05:00.000Z';
  const index: BlobRead = { etag: '"control-index"', text: JSON.stringify({ schemaVersion: 1, protocol: NATIVE_OBSERVATION_INBOX_LATEST_PROTOCOL, ...identity, receivedAt }) };
  const revision: BlobRead = { etag: '"control-revision"', text: JSON.stringify({ schemaVersion: 1, protocol: NATIVE_OBSERVATION_INBOX_PROTOCOL,
    authority: 'ingestion_only', status: 'recibido_sin_validar', ...identity, cameraName: 'handoff', receivedAt, documentJson }) };
  const readIndex = vi.spyOn(PlatformNativeObservationInboxLatestStore.prototype, 'read').mockResolvedValue(index);
  const readRevision = vi.spyOn(PlatformNativeEvidenceInboxStore.prototype, 'read').mockResolvedValue(revision);
  const readLegacy = vi.spyOn(PlatformLocalLedgerStore.prototype, 'read').mockRejectedValue(Error('native_rebind_ledger_fenced'));
  const put = vi.spyOn(PlatformLocalLedgerStore.prototype, 'compareAndPut').mockRejectedValue(Error('write_forbidden'));
  return { controlScope, identity, receivedAt, readIndex, readRevision, readLegacy, put };
}
describe('real confirmed index selection with control14dicseq16acuse inbox mock', () => {
  const denied = () => new LedgerStorageError('ledger_storage_read_failed_403', 'object_get', 403);
  it('selects the entire Dec14 seq16 control without reading or changing the held legacy ledger', async () => {
    const f = control14InboxMock();
    const deps = { now: () => new Date('2026-12-16T00:00:00Z') };
    const first = await readCameraDetectionStatus(f.controlScope, deps), second = await readCameraDetectionStatus(f.controlScope, deps);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ availability: 'available', sequence: 16, documentSha256: f.identity.documentSha256,
      receivedAt: f.receivedAt, source: 'native_evidence_inbox', inboxAvailability: 'received', detectedTracks: 1,
      locallyVerifiedTargets: 0, withoutSameFrameEvidence: 1, uniquePhysicalDeliveries: null, manualOrSalesCountsUsed: false });
    if (first.availability === 'available') {
      expect(first.records).toHaveLength(1); expect(first.records[0]).toMatchObject({ sourceEventId: 'control14dicseq16acuse', size: 'unknown' });
    }
    expect(f.readIndex).toHaveBeenCalledWith(confirmedObservationInboxLatestKey(f.controlScope));
    expect(f.readIndex).toHaveBeenCalledTimes(4); expect(f.readRevision).toHaveBeenCalledTimes(4);
    expect(f.readLegacy).not.toHaveBeenCalled(); expect(f.put).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it('recovers original index object_get403 from its safe inbox wrapper even if legacy also fails403', async () => {
    const f = control14InboxMock(); f.readIndex.mockRejectedValue(denied()); f.readLegacy.mockRejectedValue(denied());
    const status = await readCameraDetectionStatus(f.controlScope);
    expect(status).toMatchObject({ availability: 'unavailable', diagnostic: {
      inbox: { stage: 'object_get', blockerCode: 'ledger_storage_read_failed', upstreamStatus: 403 },
      legacy: { stage: 'object_get', blockerCode: 'ledger_storage_read_failed', upstreamStatus: 403 },
    } });
    expect(f.readRevision).not.toHaveBeenCalled(); expect(f.put).not.toHaveBeenCalled();
  });
  it('recovers original presign403 without exposing the response body or URL', async () => {
    const f = control14InboxMock(); f.readIndex.mockRejectedValue(Error('Storage signed URL failed (403): SECRET https://private.invalid/?key=PRIVATE'));
    f.readLegacy.mockResolvedValue(null);
    const status = await readCameraDetectionStatus(f.controlScope);
    expect(status).toMatchObject({ availability: 'unavailable', diagnostic: { inbox: { stage: 'presign_get', blockerCode: 'storage_signed_url_request_failed', upstreamStatus: 403 } } });
    expect(JSON.stringify(status)).not.toMatch(/SECRET|PRIVATE|https:|key=/); expect(f.put).not.toHaveBeenCalled();
  });
  it('treats an invalid index as unavailable, not absent, and preserves the legacy hold cause', async () => {
    const f = control14InboxMock(); f.readIndex.mockResolvedValue({ text: '{', etag: '"invalid-index"' });
    expect(await readCameraDetectionStatus(f.controlScope)).toMatchObject({ availability: 'unavailable', diagnostic: {
      inbox: { stage: 'stored_validation', blockerCode: 'camera_inbox_index_invalid' },
      legacy: { stage: 'object_fence', blockerCode: 'native_rebind_ledger_fenced' },
    } });
    expect(f.readRevision).not.toHaveBeenCalled(); expect(f.put).not.toHaveBeenCalled();
  });
});

describe('adapter-path absence and fallback diagnostics', () => {
  it('returns absent only after default index and legacy adapters both report object404/null', async () => {
    const f = control14InboxMock(); f.readIndex.mockResolvedValue(null); f.readLegacy.mockResolvedValue(null);
    expect(await readCameraDetectionStatus(f.controlScope)).toMatchObject({ availability: 'absent', businessDate: '2026-12-14' });
    expect(f.readIndex).toHaveBeenCalledOnce(); expect(f.readLegacy).toHaveBeenCalledOnce();
    expect(f.readRevision).not.toHaveBeenCalled(); expect(f.put).not.toHaveBeenCalled();
  });
  it('keeps revision403 as the inbox cause rather than a legacy read failure', async () => {
    const f = control14InboxMock(); f.readRevision.mockRejectedValue(new LedgerStorageError('ledger_storage_read_failed_403', 'object_get', 403));
    f.readLegacy.mockResolvedValue(null);
    expect(await readCameraDetectionStatus(f.controlScope)).toMatchObject({ availability: 'unavailable', diagnostic: {
      inbox: { stage: 'object_get', blockerCode: 'ledger_storage_read_failed', upstreamStatus: 403 },
    } });
    expect(f.put).not.toHaveBeenCalled();
  });
  it('retains invalid-index warning when a legacy view is valid, without accumulating revisions', async () => {
    const f = control14InboxMock(); f.readIndex.mockResolvedValue({ text: '{', etag: '"invalid-index"' });
    const status = await readCameraDetectionStatus(f.controlScope, { readLegacy: async () => view });
    expect(status).toMatchObject({ availability: 'available', source: 'legacy', inboxAvailability: 'unavailable', records: [{ size: 'unknown' }],
      diagnostic: { inbox: { stage: 'stored_validation', blockerCode: 'camera_inbox_index_invalid' } } });
    expect(f.readRevision).not.toHaveBeenCalled(); expect(f.put).not.toHaveBeenCalled();
  });
  it.each(['AbortError', 'SyntaxError', 'ZodError'])('preserves original wrapped safe cause %s rather than inventing a new stage', async name => {
    const f = control14InboxMock(); f.readIndex.mockRejectedValue(Object.assign(Error('PRIVATE https://private.invalid'), { name }));
    f.readLegacy.mockResolvedValue(null);
    const status = await readCameraDetectionStatus(f.controlScope);
    const blockerCode = name === 'AbortError' ? 'request_interrupted' : name === 'SyntaxError' ? 'json_decode_failed' : 'schema_validation_failed';
    expect(status).toMatchObject({ availability: 'unavailable', diagnostic: { inbox: { stage: 'unknown', blockerCode } } });
    expect(JSON.stringify(status)).not.toMatch(/PRIVATE|https:/);
  });
});
