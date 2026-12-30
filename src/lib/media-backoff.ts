// All HLS route bundles in this process share the same outbound IP. Respect
// upstream limits across foreground, recovery probes and speculative requests.
const shared = globalThis as typeof globalThis & {
  decoMediaBackoff?: Map<string, number>;
};
const limited = (shared.decoMediaBackoff ??= new Map<string, number>());
const MAX_HOSTS = 512;

export function retryAfterSeconds(value: string | null, now = Date.now()) {
  const delay =
    value && /^\d+$/.test(value)
      ? Number(value)
      : Math.ceil((Date.parse(value || '') - now) / 1000);
  return Number.isFinite(delay) ? Math.min(120, Math.max(1, delay)) : 5;
}

export function recordMediaLimit(host: string, retryAfter: string | null) {
  const now = Date.now();
  const expires = Math.max(
    limited.get(host) ?? 0,
    now + retryAfterSeconds(retryAfter, now) * 1000,
  );
  limited.delete(host);
  if (limited.size >= MAX_HOSTS)
    limited.delete(limited.keys().next().value as string);
  limited.set(host, expires);
  return Math.ceil((expires - now) / 1000);
}

export function mediaBackoffSeconds(host: string) {
  const expires = limited.get(host);
  if (!expires) return 0;
  const remaining = Math.ceil((expires - Date.now()) / 1000);
  if (remaining <= 0) limited.delete(host);
  return Math.max(0, remaining);
}
