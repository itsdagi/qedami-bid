/**
 * Ethiopian phone numbers. Stored in E.164 as `+251[79]XXXXXXXX`; users may type
 * `09…`, `07…`, `9…`, `7…`, `2519…`, `+2519…` and the same with 7.
 */

export const E164_ET = /^\+251[79]\d{8}$/;

/** Normalise user input to E.164, or return null if it is not an Ethiopian mobile number. */
export function normalizeEthiopianPhone(input: string): string | null {
  if (typeof input !== 'string') return null;

  // Drop spaces, dashes, dots and brackets; keep a leading plus.
  const cleaned = input.trim().replace(/[\s\-().]/g, '');
  if (cleaned === '') return null;
  if (!/^\+?\d+$/.test(cleaned)) return null;

  const digits = cleaned.startsWith('+') ? cleaned.slice(1) : cleaned;

  let national: string | null = null;
  if (/^251[79]\d{8}$/.test(digits)) national = digits.slice(3);
  else if (/^0[79]\d{8}$/.test(digits)) national = digits.slice(1);
  else if (/^[79]\d{8}$/.test(digits)) national = digits;

  if (national === null) return null;
  return `+251${national}`;
}

export function isEthiopianPhone(value: string): boolean {
  return E164_ET.test(value);
}

/** Mask for logs and public pages: `+251911234567` → `+2519****4567`. */
export function maskPhone(phone: string): string {
  if (!phone) return '';
  if (phone.length <= 8) return `${phone.slice(0, 2)}****`;
  return `${phone.slice(0, 5)}****${phone.slice(-4)}`;
}
