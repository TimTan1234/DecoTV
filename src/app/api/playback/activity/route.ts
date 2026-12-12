import { NextRequest } from 'next/server';

import { verifyApiAuth } from '@/lib/auth';
import { playbackRuntime } from '@/lib/playback-runtime';
import { findApiSite } from '@/lib/search-expansion';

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
  if (body.playing || body.failed === true) {
    if (!(await findApiSite(body.source, user)))
      return new Response(null, { status: 403 });
    const height =
      Number.isInteger(body.height) && body.height <= 8640 ? body.height : 0;
    playbackRuntime.observe(body.source, height, body.failed === true);
  }
  const mbps =
    Number.isFinite(body.mbps) && body.mbps >= 0 && body.mbps <= 1000
      ? body.mbps
      : null;
  playbackRuntime.report(id, user, mbps, body.playing);
  return new Response(null, { status: 204 });
}
