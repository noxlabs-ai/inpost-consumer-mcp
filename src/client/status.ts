/** Normalize mobile / ShipX status strings for comparison. */
export function normalizeParcelStatus(status: string | undefined | null): string {
  return (status ?? "").trim().toUpperCase().replace(/-/g, "_");
}

/**
 * Statuses that will not change. A ShipX lookup cannot move them into another
 * bucket, so list filtering can trust the mobile value.
 * `COLLECTED_FROM_SENDER` is not here — that means the courier picked the
 * parcel up from the sender and it is still in transit.
 */
const CLOSED_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "DELIVERED",
  "COLLECTED",
  "PICKED_UP",
  "CANCELED",
  "CANCELLED",
]);

/**
 * Finished for the recipient, but tracking can still move to another terminal
 * status (expired → returned, returned → delivered back to the sender).
 */
const OPEN_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "RETURNED",
  "RETURNED_TO_SENDER",
  "EXPIRED",
  "PICKUP_TIME_EXPIRED",
  "STACK_PARCEL_PICKUP_TIME_EXPIRED",
  "STACK_PARCEL_IN_BOX_MACHINE_PICKUP_TIME_EXPIRED",
]);

export type ParcelStatusKind = "in_progress" | "closed" | "open_terminal";

/** Classify a mobile or ShipX status. Blank/unknown stays in progress so it is not hidden. */
export function classifyParcelStatus(status: string | undefined | null): ParcelStatusKind {
  const normalized = normalizeParcelStatus(status);
  if (!normalized) return "in_progress";
  if (CLOSED_TERMINAL_STATUSES.has(normalized)) return "closed";
  if (OPEN_TERMINAL_STATUSES.has(normalized)) return "open_terminal";
  return "in_progress";
}

/** Delivered, collected, canceled, returned, or expired — not an active parcel. */
export function isTerminalParcelStatus(status: string | undefined | null): boolean {
  const kind = classifyParcelStatus(status);
  return kind === "closed" || kind === "open_terminal";
}

/** Still in progress. Unknown statuses are kept so a new code is not hidden. */
export function isActiveParcelStatus(status: string | undefined | null): boolean {
  return !isTerminalParcelStatus(status);
}

/**
 * Whether a list cross-check should call ShipX for this mobile status.
 * Closed parcels are already final. Returned/expired parcels are also skipped
 * when the caller asked for active parcels only, because a later status is
 * still terminal. In-progress parcels are always checked: the mobile list can
 * lag behind real delivery.
 */
export function shouldCrossCheckParcelStatus(
  mobileStatus: string | undefined | null,
  opts?: { activeOnly?: boolean },
): boolean {
  const kind = classifyParcelStatus(mobileStatus);
  if (kind === "in_progress") return true;
  if (kind === "closed") return false;
  return !opts?.activeOnly;
}

/**
 * Prefer ShipX when available — mobile /v4/parcels/tracked can lag
 * (e.g. still READY_TO_PICKUP after ShipX already says delivered).
 */
export function reconcileParcelStatus(
  mobileStatus: string | undefined,
  shipxStatus: string | undefined,
): string | undefined {
  if (shipxStatus?.trim()) return normalizeParcelStatus(shipxStatus);
  return mobileStatus?.trim() ? normalizeParcelStatus(mobileStatus) : mobileStatus;
}

export function statusMatchesFilter(
  status: string | undefined,
  statuses: string[] | undefined,
): boolean {
  if (!statuses?.length) return true;
  const actual = normalizeParcelStatus(status);
  return statuses.some((wanted) => normalizeParcelStatus(wanted) === actual);
}
