import { describe, expect, it } from "vitest";
import { localLedgerFailureDiagnostic, localLedgerRouteFailure } from "./localLedgerRouteErrors";

describe("native ledger fence API errors", () => {
  it.each(["submit", "receipt"] as const)("reports held ledger explicitly for %s without an ACK", operation => {
    const failure = localLedgerRouteFailure(new Error("native_rebind_ledger_fenced"), operation);
    expect(failure.code).toBe("CONFLICT");
    expect(failure.message).toMatch(/^native_rebind_ledger_fenced:/);
    expect(failure.message).toContain("No receipt confirmed");
    expect(failure).not.toHaveProperty("receipt");
  });
  it.each(["submit", "receipt"] as const)("reports terminal cancellation explicitly for %s without an ACK", operation => {
    const failure = localLedgerRouteFailure(new Error("native_rebind_ledger_cancelled"), operation);
    expect(failure.code).toBe("CONFLICT");
    expect(failure.message).toMatch(/^native_rebind_ledger_cancelled:/);
    expect(failure.message).toContain("No receipt confirmed");
    expect(failure).not.toHaveProperty("receipt");
    expect(localLedgerFailureDiagnostic(new Error("native_rebind_ledger_cancelled"))).toEqual({
      stage: "object_fence", blockerCode: "native_rebind_ledger_cancelled",
    });
    expect(localLedgerRouteFailure(new Error("native_rebind_ledger_cancelled SECRET"), operation).message).not.toContain("SECRET");
    expect(localLedgerRouteFailure(new Error("native_rebind_ledger_cancelled SECRET"), operation).code).toBe("INTERNAL_SERVER_ERROR");
  });
  it.each(["submit", "receipt"] as const)("does not leak arbitrary storage exception text for %s", operation => {
    const failure = localLedgerRouteFailure(new Error("https://private.invalid/?secret=DO_NOT_ECHO"), operation);
    expect(failure.code).toBe("INTERNAL_SERVER_ERROR");
    expect(failure.message).not.toContain("DO_NOT_ECHO");
    expect(failure.message).not.toContain("https://");
  });
  it.each(["submit", "receipt"] as const)("does not convert storage 403 to held/absent for %s", operation => {
    expect(localLedgerRouteFailure(new Error("ledger_storage_read_failed_403"), operation).code).toBe("INTERNAL_SERVER_ERROR");
  });
  it("preserves the prior submit revision conflict", () => {
    expect(localLedgerRouteFailure(new Error("stale_ledger_revision"), "submit")).toEqual({
      code: "CONFLICT", message: "Ledger version conflict; reconcile before retrying",
    });
  });
  it("matches only the known exact error code", () => {
    expect(localLedgerRouteFailure(new Error("native_rebind_ledger_fenced secret=DO_NOT_ECHO"), "receipt")).toEqual({
      code: "INTERNAL_SERVER_ERROR", message: "Local receipt is not available",
    });
  });
});

describe("safe native ledger diagnostics", () => {
  it.each([
    ["ledger_storage_read_failed_403", "object_get", "ledger_storage_read_failed", 403],
    ["ledger_storage_read_failed_500", "object_get", "ledger_storage_read_failed", 500],
    ["ledger_storage_presign_failed_401", "presign_put", "ledger_storage_presign_failed", 401],
    ["ledger_storage_write_failed_503", "object_put", "ledger_storage_write_failed", 503],
    ["Storage signed URL failed (403): SECRET https://signed.invalid/?key=PRIVATE", "presign_get", "storage_signed_url_request_failed", 403],
  ] as const)("allows only stage, fixed code and status for %s", (message, stage, blockerCode, upstreamStatus) => {
    expect(localLedgerFailureDiagnostic(new Error(message))).toEqual({stage, blockerCode, upstreamStatus});
    const failure = localLedgerRouteFailure(new Error(message), "receipt");
    expect(failure.code).toBe("INTERNAL_SERVER_ERROR");
    expect(failure.message).not.toMatch(/SECRET|PRIVATE|https:/);
  });
  it.each([
    ["ledger_storage_etag_missing", "object_get"],
    ["ledger_storage_etag_not_strong", "object_get"],
    ["ledger_storage_content_encoding_present", "object_get"],
    ["native_rebind_object_fence_cas_destination_unavailable", "presign_put"],
    ["native_rebind_object_fence_cas_ack_unconfirmed", "object_put"],
    ["stored_fence_version_mismatch", "stored_validation"],
    ["counter_calibration_scope", "stored_validation"],
    ["ledger_storage_not_configured", "configuration"],
  ] as const)("preserves exact known diagnostic %s", (blockerCode, stage) => {
    expect(localLedgerFailureDiagnostic(new Error(blockerCode))).toEqual({stage, blockerCode});
  });
  it.each([
    ["ZodError", "schema_validation_failed"],
    ["SyntaxError", "json_decode_failed"],
    ["TimeoutError", "request_interrupted"],
    ["AbortError", "request_interrupted"],
  ] as const)("does not invent a stage or expose private details for %s", (name, blockerCode) => {
    const error = new Error("SECRET RESPONSE"); error.name = name;
    expect(localLedgerFailureDiagnostic(error)).toEqual({stage: "unknown", blockerCode});
    expect(localLedgerRouteFailure(error, "receipt").message).not.toContain("SECRET");
  });
  it("bounds upstream status and accepts it only from known storage errors", () => {
    const error = Object.assign(new Error("ledger_storage_etag_missing"), {name: "LedgerStorageError", status: 200 as unknown});
    expect(localLedgerFailureDiagnostic(error).upstreamStatus).toBe(200);
    for (const status of [0, 999, NaN, Infinity, "200", "SECRET", 403.5]) {
      error.status = status;
      expect(localLedgerFailureDiagnostic(error).upstreamStatus).toBeUndefined();
    }
    expect(localLedgerFailureDiagnostic(new Error("ledger_storage_read_failed_999"))).toEqual({stage: "unknown", blockerCode: "unclassified_failure"});
  });
  it.each(["__proto__", "constructor", "native_rebind_ledger_fenced SECRET", "https://private.invalid/?key=SECRET"])("rejects unknown or prototype diagnostic %s", message => {
    expect(localLedgerFailureDiagnostic(new Error(message))).toEqual({stage: "unknown", blockerCode: "unclassified_failure"});
    expect(localLedgerRouteFailure(new Error(message), "receipt").message).toBe("Local receipt is not available");
  });
});
