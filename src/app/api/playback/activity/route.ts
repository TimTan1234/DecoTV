import { NextRequest } from 'next/server';

import { verifyApiAuth } from '@/lib/auth';
import { playbackRuntime } from '@/lib/playback-runtime';
import { findApiSite } from '@/lib/search-expansion';
import { isBridgeSourceKey } from '@/lib/tvbox/bridge-policy';
import { rememberPlayedLine } from '@/lib/tvbox/playback-cache';
import {
  bridgeStreaks,
  identityTag,
  noteBridgeStage,
} from '@/lib/tvbox/source-adapters';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const auth = verifyApiAuth(request);
  if (!auth.isValid) return new Response(null, { status: 401 });
  if (!request.headers.get('content-type')?.startsWith('application/json'))
    return new Response(null, { status: 415 });
  const body = await request.json().catch(() => null);
  if (
    typeof body?.id !== 'string' ||
    !/^[a-z0-9-]{1,64}$/i.test(body.id) ||
    typeof body.source !== 'string' ||
    typeof body.playing !== 'boolean'
  )
    return new Response(null, { status: 400 });
  const user = auth.username || '__local__';
  const id = JSON.stringify([user, body.id]);
  const pending =
    !body.playing &&
    !body.failed &&
    (body.phase === 'starting' || body.phase === 'waiting')
      ? body.phase
      : false;
  if (!body.playing) bridgeStreaks.delete(id);
  if (pending || body.playing || body.failed === true) {
    const site = await findApiSite(body.source, user);
    const previous = bridgeStreaks.get(id);
    bridgeStreaks.delete(id);
    if (!site) return new Response(null, { status: 403 });
    const height =
      Number.isInteger(body.height) && body.height <= 8640 ? body.height : 0;
    if (!pending)
      playbackRuntime.observe(body.source, height, body.failed === true);
    if (
      isBridgeSourceKey(body.source) &&
      site.bridgeIdentity &&
      body.playing &&
      !body.failed &&
      height > 0 &&
      body.advanced === true &&
      Number.isSafeInteger(body.seq) &&
      body.seq > 0 &&
      body.version ===
        site.bridgeRevision + '.' + identityTag(site.bridgeIdentity)
    ) {
      const now = Date.now();
      if (body.mediaVersion && (!previous || body.seq > previous.seq))
        rememberPlayedLine(user, site, body.mediaVersion);
      if (
        previous &&
        previous.key === body.source &&
        previous.version === body.version &&
        body.seq === previous.seq + 1 &&
        now - previous.at >= 8000 &&
        now - previous.at <= 15000
      )
        noteBridgeStage(body.source, 'played');
      if (!previous || body.seq > previous.seq)
        bridgeStreaks.set(id, {
          key: body.source,
          version: body.version,
          seq: body.seq,
          at: now,
        });
      if (bridgeStreaks.size > 2000)
        bridgeStreaks.delete(bridgeStreaks.keys().next().value as string);
    }
  }
  const mbps =
    Number.isFinite(body.mbps) && body.mbps >= 0 && body.mbps <= 1000
      ? body.mbps
      : null;
  playbackRuntime.report(id, user, mbps, pending || body.playing);
  return new Response(null, { status: 204 });
}
