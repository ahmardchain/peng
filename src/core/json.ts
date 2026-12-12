/** JSON with bigint → decimal string. Also a guard that no private key ever appears in output. */
export function toJson(x: unknown, space = 2): string {
  return JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), space);
}

/** Matches a 32-byte hex secret. Tx hashes are also 32 bytes, so callers check against known keys. */
export function containsKey(text: string, keys: Array<string | undefined>): boolean {
  const lower = text.toLowerCase();
  return keys.some((k) => !!k && lower.includes(k.toLowerCase().replace(/^0x/, '')));
}
