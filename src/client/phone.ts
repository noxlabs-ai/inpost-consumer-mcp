/** Split E.164 (e.g. +48571407002) into InPost mobile account phoneNumber parts. */
export function splitPhoneNumber(phoneNumber: string): { prefix: string; value: string } {
  const raw = phoneNumber.trim().replace(/[\s-]/g, "");
  if (!raw.startsWith("+") || !/^\+\d+$/.test(raw)) {
    throw new Error(`Invalid phone number (expected E.164 like +48123456789): ${phoneNumber}`);
  }
  // Prefer country-code lengths that leave a 9-digit national number (InPost mobile).
  for (const codeLen of [2, 3, 1]) {
    const m = raw.match(new RegExp(`^(\\+\\d{${codeLen}})(\\d{9})$`));
    if (m) return { prefix: m[1]!, value: m[2]! };
  }
  throw new Error(`Invalid phone number (expected +<cc><9 digits>): ${phoneNumber}`);
}

export function phoneNumberBody(phoneNumber: string): {
  phoneNumber: { prefix: string; value: string };
} {
  return { phoneNumber: splitPhoneNumber(phoneNumber) };
}
