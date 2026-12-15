import { useInsertionEffect } from 'react';

import { isLikelyHlsUrl } from '@/lib/player/hls-url';
import { isBridgeSourceKey } from '@/lib/tvbox/bridge-policy';

// Video has no per-element referrer policy. Install the document policy before
// the player attaches its source, and keep it through seeks and Range retries.
export function useBridgeFileReferrer(source: string, url: string) {
  const active = isBridgeSourceKey(source) && !!url && !isLikelyHlsUrl(url);

  useInsertionEffect(() => {
    if (!active) return;
    const policies = document.head.querySelectorAll('meta[name="referrer" i]');
    const previous =
      policies[policies.length - 1]?.getAttribute('content') ||
      'strict-origin-when-cross-origin';
    if (previous === 'no-referrer' || previous === 'same-origin') return;

    const policy = document.createElement('meta');
    policy.name = 'referrer';
    policy.content = 'same-origin';
    document.head.appendChild(policy);
    return () => {
      // Removing the tag alone leaves its policy in effect on SPA navigation.
      policy.content = previous;
      policy.remove();
    };
  }, [active]);
}
