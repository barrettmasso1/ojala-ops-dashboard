/** Safe API errors for native ledger operations. Never clears a fence or ACKs. */
export type LocalLedgerRouteOperation = "submit" | "receipt";
export type LocalLedgerRouteFailure = {
  code: "CONFLICT" | "INTERNAL_SERVER_ERROR";
  message: string;
};

export type LocalLedgerFailureDiagnostic = {
  stage: "object_get" | "presign_get" | "presign_put" | "object_put" | "stored_validation" | "reference_validation" | "configuration" | "storage_url_validation" | "object_fence" | "unknown";
  blockerCode: string;
  upstreamStatus?: number;
};
const statusNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;

/** Only static allowlisted codes/stages and bounded HTTP status may leave here.
 * It deliberately drops exception bodies, signed URLs, keys, tokens and stacks.
 * These diagnostics classify the failure observed, not an assumed root cause. */
export function localLedgerFailureDiagnostic(error: unknown): LocalLedgerFailureDiagnostic {
  if (!(error instanceof Error)) return {stage: "unknown", blockerCode: "unclassified_failure"};
  const fixed: Record<string, LocalLedgerFailureDiagnostic> = {
    native_rebind_ledger_fenced: {stage: "object_fence", blockerCode: "native_rebind_ledger_fenced"},
    native_rebind_ledger_cancelled: {stage: "object_fence", blockerCode: "native_rebind_ledger_cancelled"},
    ledger_storage_etag_missing: {stage: "object_get", blockerCode: "ledger_storage_etag_missing"},
    ledger_storage_etag_not_strong: {stage: "object_get", blockerCode: "ledger_storage_etag_not_strong"},
    ledger_storage_content_encoding_present: {stage: "object_get", blockerCode: "ledger_storage_content_encoding_present"},
    storage_object_too_large: {stage: "object_get", blockerCode: "storage_object_too_large"},
    storage_body_missing: {stage: "object_get", blockerCode: "storage_body_missing"},
    ledger_storage_presign_missing: {stage: "presign_put", blockerCode: "ledger_storage_presign_missing"},
    native_rebind_object_fence_cas_destination_unavailable: {stage: "presign_put", blockerCode: "native_rebind_object_fence_cas_destination_unavailable"},
    native_rebind_object_fence_cas_ack_unconfirmed: {stage: "object_put", blockerCode: "native_rebind_object_fence_cas_ack_unconfirmed"},
    native_rebind_object_fence_capability_unavailable: {stage: "configuration", blockerCode: "native_rebind_object_fence_capability_unavailable"},
    ledger_storage_not_configured: {stage: "configuration", blockerCode: "ledger_storage_not_configured"},
    "Storage config missing: set BUILT_IN_FORGE_API_URL and BUILT_IN_FORGE_API_KEY": {stage: "configuration", blockerCode: "ledger_storage_not_configured"},
    untrusted_storage_url: {stage: "storage_url_validation", blockerCode: "untrusted_storage_url"},
    stored_store_mismatch: {stage: "stored_validation", blockerCode: "stored_store_mismatch"},
    stored_scope_mismatch: {stage: "stored_validation", blockerCode: "stored_scope_mismatch"},
    stored_fence_version_mismatch: {stage: "stored_validation", blockerCode: "stored_fence_version_mismatch"},
    counter_calibration_scope: {stage: "stored_validation", blockerCode: "counter_calibration_scope"},
    observation_checksum: {stage: "stored_validation", blockerCode: "observation_checksum"},
    ledger_checksum_or_size: {stage: "stored_validation", blockerCode: "ledger_checksum_or_size"},
    provisional_reference_not_owner_confirmed: {stage: "reference_validation", blockerCode: "provisional_reference_not_owner_confirmed"},
    persisted_ledger_missing: {stage: "object_get", blockerCode: "persisted_ledger_missing"},
  };
  if (Object.hasOwn(fixed, error.message)) {
    const diagnostic = {...fixed[error.message]};
    const status = (error as Error & {status?: unknown}).status;
    if (error.name === "LedgerStorageError" && statusNumber(status)) diagnostic.upstreamStatus = status;
    return diagnostic;
  }
  const storage = /^(ledger_storage_read_failed|ledger_storage_presign_failed|ledger_storage_write_failed)_(\d{3})$/.exec(error.message);
  if (storage && statusNumber(Number(storage[2]))) {
    const stage = storage[1] === "ledger_storage_read_failed" ? "object_get"
      : storage[1] === "ledger_storage_presign_failed" ? "presign_put" : "object_put";
    return {stage, blockerCode: storage[1], upstreamStatus: Number(storage[2])};
  }
  // The current shared presigner embeds an arbitrary response body in its
  // exception. Read only its known prefix/status and never forward the body.
  const presignGet = /^Storage signed URL failed \((\d{3})\):/.exec(error.message);
  if (presignGet && statusNumber(Number(presignGet[1])))
    return {stage: "presign_get", blockerCode: "storage_signed_url_request_failed", upstreamStatus: Number(presignGet[1])};
  // A generic decoder/validator may run at multiple points (e.g. presigner
  // response or stored document). Its class alone cannot identify the stage.
  if (error.name === "ZodError") return {stage: "unknown", blockerCode: "schema_validation_failed"};
  if (error.name === "SyntaxError") return {stage: "unknown", blockerCode: "json_decode_failed"};
  if (error.name === "TimeoutError" || error.name === "AbortError")
    return {stage: "unknown", blockerCode: "request_interrupted"};
  return {stage: "unknown", blockerCode: "unclassified_failure"};
}

function withSafeDiagnostic(message: string, error: unknown): string {
  const diagnostic = localLedgerFailureDiagnostic(error);
  if (diagnostic.blockerCode === "unclassified_failure") return message;
  return message + " [stage=" + diagnostic.stage + "; blocker=" + diagnostic.blockerCode
    + (diagnostic.upstreamStatus === undefined ? "" : "; upstream_status=" + diagnostic.upstreamStatus) + "]";
}

export function localLedgerRouteFailure(error: unknown, operation: LocalLedgerRouteOperation): LocalLedgerRouteFailure {
  // An active server-owned fence is an explicit reconciliation blocker, not
  // proof of an absent ledger and not permission to send the document again.
  // Match this known code exactly: never return arbitrary storage messages,
  // signed URLs, tokens, document contents or private exception details.
  if (error instanceof Error && error.message === "native_rebind_ledger_fenced") {
    return {
      code: "CONFLICT",
      message: "native_rebind_ledger_fenced: a server-owned operation holds this ledger. No receipt confirmed; reconcile that operation without resending or releasing its hold blindly.",
    };
  }
  if (error instanceof Error && error.message === "native_rebind_ledger_cancelled") {
    return {
      code: "CONFLICT",
      message: "native_rebind_ledger_cancelled: this legacy ledger day is administratively quarantined. No receipt confirmed; do not resend or finalize legacy evidence. Independent ingestion remains separate.",
    };
  }
  if (operation === "submit") {
    const conflict = error instanceof Error && /conflict|stale|omitted|changed|reopened|mismatch/.test(error.message);
    return conflict
      ? { code: "CONFLICT", message: "Ledger version conflict; reconcile before retrying" }
      : { code: "INTERNAL_SERVER_ERROR", message: withSafeDiagnostic("Local detection storage unavailable; no receipt confirmed", error) };
  }
  return { code: "INTERNAL_SERVER_ERROR", message: withSafeDiagnostic("Local receipt is not available", error) };
}
