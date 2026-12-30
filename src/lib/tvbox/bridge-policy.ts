/**
 * Browser-safe Bridge rules shared by the play page and the server routes.
 * No Node imports: this module is bundled into the client.
 */

export const BRIDGE_EPISODE_PATH = '/api/tvbox/episode';

export const isBridgeSourceKey = (key?: string) =>
  /^bridge_[\da-f]{16}$/.test(key || '');

type SourceRank = { source: string; bridge_supplement?: boolean };

/** Only break ties between the two TVBox groups. CMS participates in
 * the separate fallback round and keeps its existing quality ranking. */
export function compareBridgeGroups(a?: SourceRank, b?: SourceRank) {
  if (!isBridgeSourceKey(a?.source) || !isBridgeSourceKey(b?.source)) return 0;
  return Number(!!a?.bridge_supplement) - Number(!!b?.bridge_supplement);
}

/** A Bridge episode reference is never media: it must be resolved, never cached or played as-is. */
export function isBridgeEpisodeUrl(raw?: string) {
  if (!raw) return false;
  try {
    return (
      new URL(raw.trim(), 'http://bridge.invalid').pathname ===
      BRIDGE_EPISODE_PATH
    );
  } catch {
    return false;
  }
}

/**
 * Single eligibility rule for every automatic path (initial pick, failure and
 * stall recovery, background probing, continuation results, cached details):
 * CMS sources are unaffected; a Bridge source joins only when the owner
 * allowed automatic recovery when it was produced. Manual selection does not
 * go through this rule. The probe route re-checks the current setting.
 */
export function isAutoSelectable(source: {
  source: string;
  bridge_auto?: boolean;
}) {
  return !isBridgeSourceKey(source.source) || source.bridge_auto === true;
}

/**
 * Whether `source` matches an explicit user-authorized target (URL source+id,
 * manual switch, or explicit playback history resume). System-selected defaults
 * are never recorded as a user target.
 */
export function isUserSelectedSource(
  source: { source: string; id: string },
  userTarget?: { source: string; id: string } | null,
) {
  return Boolean(
    userTarget &&
    source.source === userTarget.source &&
    source.id === userTarget.id,
  );
}

/**
 * Keep an explicitly user-selected Bridge source sticky across normal episode
 * switches and auto-next when it still owns the target episode, so automatic
 * quality probing does not silently switch the user away to CMS.
 */
export function shouldKeepUserSelectedBridge(
  source: { source: string; id: string },
  userTarget?: { source: string; id: string } | null,
) {
  return (
    isBridgeSourceKey(source.source) && isUserSelectedSource(source, userTarget)
  );
}

/** Structured upstream/proxy media error categories exposed by HLS proxy routes. */
export type MediaErrorKind =
  | 'upstream-rate-limited'
  | 'upstream-auth-refused'
  | 'upstream-media-expired'
  | 'proxy-invalid-signature'
  | 'upstream-timeout'
  | 'upstream-network'
  | 'upstream-server-error'
  | 'proxy-internal-error'
  | 'proxy-local-overload';

export const MEDIA_ERROR_HEADER = 'X-DecoTV-Media-Error';
export const UPSTREAM_STATUS_HEADER = 'X-DecoTV-Upstream-Status';

const VALID_MEDIA_ERROR_KINDS = new Set<MediaErrorKind>([
  'upstream-rate-limited',
  'upstream-auth-refused',
  'upstream-media-expired',
  'proxy-invalid-signature',
  'upstream-timeout',
  'upstream-network',
  'upstream-server-error',
  'proxy-internal-error',
  'proxy-local-overload',
]);

export function parseMediaErrorKind(
  raw: string | null | undefined,
): MediaErrorKind | undefined {
  const value = (raw || '').trim() as MediaErrorKind;
  return VALID_MEDIA_ERROR_KINDS.has(value) ? value : undefined;
}

/** Classify an upstream HTTP status from a media origin. */
export function classifyUpstreamHttpStatus(status: number): {
  kind: MediaErrorKind;
  proxyStatus: number;
  message: string;
} {
  if (status === 429) {
    return {
      kind: 'upstream-rate-limited',
      proxyStatus: 429,
      message: 'Upstream media rate limited',
    };
  }
  if (status === 401 || status === 403) {
    return {
      kind: 'upstream-auth-refused',
      proxyStatus: status,
      message: 'Upstream media authorization refused',
    };
  }
  if (status === 404 || status === 410) {
    return {
      kind: 'upstream-media-expired',
      proxyStatus: status,
      message: 'Upstream media not found or expired',
    };
  }
  return {
    kind: 'upstream-server-error',
    proxyStatus: 502,
    message: 'Upstream returned non-OK',
  };
}

/**
 * Extract structured proxy classification and HTTP status from an HLS.js error
 * payload (compatible with XHR and Fetch loaders).
 */
export function extractHlsMediaFailure(data: {
  url?: string;
  context?: { url?: string };
  frag?: { url?: string };
  response?: { code?: number; text?: string; url?: string };
  networkDetails?: {
    responseURL?: string;
    getResponseHeader?: (name: string) => string | null;
    headers?: { get?: (name: string) => string | null };
  };
  mediaErrorKind?: string;
  mediaVersion?: string;
}): {
  status?: number;
  mediaErrorKind?: MediaErrorKind;
  url?: string;
  mediaVersion?: string;
} {
  const code = Number(data?.response?.code);
  const status = Number.isFinite(code) && code > 0 ? code : undefined;
  let mediaErrorKind = parseMediaErrorKind(data?.mediaErrorKind);
  if (!mediaErrorKind && data?.networkDetails) {
    const headerValue =
      data.networkDetails.getResponseHeader?.(MEDIA_ERROR_HEADER) ??
      data.networkDetails.getResponseHeader?.(
        MEDIA_ERROR_HEADER.toLowerCase(),
      ) ??
      data.networkDetails.headers?.get?.(MEDIA_ERROR_HEADER.toLowerCase()) ??
      data.networkDetails.headers?.get?.(MEDIA_ERROR_HEADER);
    mediaErrorKind = parseMediaErrorKind(headerValue);
  }
  if (!mediaErrorKind && typeof data?.response?.text === 'string') {
    try {
      const parsed = JSON.parse(data.response.text) as { errorKind?: string };
      mediaErrorKind = parseMediaErrorKind(parsed?.errorKind);
    } catch {
      // Non-JSON response body (e.g., direct upstream HTML error page).
    }
  }
  const url =
    data?.url ||
    data?.context?.url ||
    data?.frag?.url ||
    data?.response?.url ||
    data?.networkDetails?.responseURL ||
    undefined;
  const mediaVersion =
    typeof data?.mediaVersion === 'string' && data.mediaVersion.trim()
      ? data.mediaVersion.trim()
      : undefined;
  return { status, mediaErrorKind, url, mediaVersion };
}

/** HTTP answers that mean a signed or tokenised media address was refused. */
const REFUSED = new Set([401, 403, 404, 410]);

/**
 * Whether a playback failure on a Bridge episode warrants one forced
 * re-resolution. A server/network error may use an untried line, but must
 * never refresh the same address or route around a proxy error.
 */
export function shouldRefreshBridgeMedia(input: {
  rawUrl?: string;
  status?: number;
  mediaErrorKind?: MediaErrorKind;
  nativeCode?: number;
  remainingLines?: number;
  alreadyRefreshed: boolean;
}) {
  if (input.alreadyRefreshed || !isBridgeEpisodeUrl(input.rawUrl)) return false;
  const spare = (input.remainingLines ?? 0) > 0;
  if (input.mediaErrorKind) {
    return (
      input.mediaErrorKind === 'upstream-auth-refused' ||
      input.mediaErrorKind === 'upstream-media-expired' ||
      (spare &&
        [
          'upstream-server-error',
          'upstream-timeout',
          'upstream-network',
        ].includes(input.mediaErrorKind))
    );
  }
  if (input.status !== undefined)
    return (
      REFUSED.has(input.status) ||
      (spare && input.status >= 500 && input.status < 600)
    );
  return input.nativeCode === 2 || input.nativeCode === 4;
}
