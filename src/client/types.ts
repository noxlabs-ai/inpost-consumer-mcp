export interface PointLocation {
  latitude?: number;
  longitude?: number;
}

export interface AddressDetails {
  street?: string;
  buildingNumber?: string;
  city?: string;
  postCode?: string;
  province?: string;
}

export interface DeliveryPointData {
  name?: string;
  locationDescription?: string;
  location?: PointLocation;
  addressDetails?: AddressDetails;
  openingHours?: string;
  type?: string[];
  location247?: boolean;
}

export interface ParcelHistory {
  status?: string;
  originStatus?: string;
  date?: string;
}

export interface Parcel {
  shipmentNumber?: string;
  shipmentType?: string;
  status?: string;
  senderName?: string;
  phoneNumber?: string;
  openCode?: string;
  qrCode?: string;
  expiryDate?: string;
  storedDate?: string;
  pickupDate?: string;
  returnedToSenderDate?: string;
  endOfWeekCollection?: boolean;
  isMobileCollectPossible?: boolean;
  isObserved?: boolean;
  pickupPoint?: DeliveryPointData;
  statusHistory?: ParcelHistory[];
  cashOnDelivery?: { amount?: number; currency?: string };
  multiCompartment?: unknown;
}

/** Parcel from listParcels, optionally reconciled with public ShipX tracking. */
export interface ListedParcel extends Parcel {
  recipientPhoneNumber: string;
  /** Original mobile API status before ShipX reconciliation. */
  mobileStatus?: string;
  /** Latest ShipX tracking status when cross-check ran. */
  shipxStatus?: string;
  /** True when ShipX was queried for this parcel. */
  shipxChecked?: boolean;
  /** Present when ShipX lookup failed; mobile status kept. */
  shipxError?: string;
}

export interface ConfirmSmsResponse {
  authToken: string;
  refreshToken: string;
}

export interface RefreshTokenResponse {
  authToken: string;
}

export interface ValidationRequest {
  geoPoint: { accuracy: number; latitude: number; longitude: number };
  parcel: { openCode: string; shipmentNumber: string };
}

export interface CompartmentValidateResponse {
  sessionUuid: string;
  sessionExpirationTime?: string;
}

export interface CompartmentOpenResponse {
  compartment?: {
    location?: { row?: number; column?: number };
    size?: string;
  };
  [key: string]: unknown;
}

export interface ReturnTicket {
  uuid?: string;
  status?: string;
  qrCode?: string;
  expiryDate?: string;
  createdDate?: string;
  parcel?: { shipmentNumber?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface ReturnTicketsResponse {
  tickets?: ReturnTicket[];
}

export interface ShipXTrackingDetail {
  status?: string;
  origin_status?: string;
  agency?: unknown;
  datetime?: string;
}

export interface ShipXTracking {
  tracking_number?: string;
  service?: string;
  type?: string;
  status?: string;
  tracking_details?: ShipXTrackingDetail[];
  custom_attributes?: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface AccountInfo {
  phoneNumber: string;
  expiresAt?: string;
  expired: boolean;
  subject?: string;
}
