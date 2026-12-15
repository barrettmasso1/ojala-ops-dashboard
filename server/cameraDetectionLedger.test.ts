import { describe, expect, it, vi } from 'vitest';
import { readCameraDetectionLedger } from './cameraDetectionLedger';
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
