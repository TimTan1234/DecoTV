import { NextRequest, NextResponse } from 'next/server';

import { verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { playbackRuntime } from '@/lib/playback-runtime';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const auth = verifyApiAuth(request);
  if (!auth.isValid || (!auth.username && !auth.isLocalMode))
    return new Response(null, { status: 401 });
  if (!auth.isLocalMode && !auth.isOwner) {
    const config = await getConfig();
    if (
      !config.UserConfig.Users.some(
        (user) =>
          user.username === auth.username &&
          user.role === 'admin' &&
          !user.banned,
      )
    )
      return new Response(null, { status: 403 });
  }
  return NextResponse.json(playbackRuntime.snapshot(), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
