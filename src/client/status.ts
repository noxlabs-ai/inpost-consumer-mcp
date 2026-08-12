/** Normalize mobile / ShipX status strings for comparison. */
export function normalizeParcelStatus(status: string | undefined | null): string {
  return (status ?? "").trim().toUpperCase().replace(/-/g, "_");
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
