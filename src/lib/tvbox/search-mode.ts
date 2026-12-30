/** Server-side deployment switch. Keep the same limit during a Bridge outage. */
export function tvboxFirstEnabled() {
  return (
    process.env.TVBOX_SEARCH_MODE === 'tvbox-first' ||
    (process.env.TVBOX_SEARCH_MODE !== 'parallel' &&
      !!process.env.TVBOX_BRIDGE_URL?.trim())
  );
}

/** Read the server's decision, never Bridge connection settings, in the browser. */
export function isTvboxFirstClient() {
  return (
    typeof window !== 'undefined' && window.RUNTIME_CONFIG?.TVBOX_FIRST === true
  );
}

export const CMS_STANDBY_LIMIT = 5;
