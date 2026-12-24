/**
 * OKX needs three credentials, exchange connections store two. The secret key
 * and passphrase therefore share apiSecret as "<secret key>:<passphrase>",
 * which keeps the database schema and API unchanged.
 * Kept apart from the adapter so the browser can import it.
 */

export function joinOkxSecret(secretKey: string, passphrase: string): string {
  return `${secretKey.trim()}:${passphrase}`;
}

/** Returns null if either part is missing. Secret keys never contain a colon; passphrases may. */
export function splitOkxSecret(apiSecret: string): { secretKey: string; passphrase: string } | null {
  const separator = apiSecret.indexOf(':');
  if (separator <= 0 || separator === apiSecret.length - 1) return null;
  return { secretKey: apiSecret.slice(0, separator), passphrase: apiSecret.slice(separator + 1) };
}
