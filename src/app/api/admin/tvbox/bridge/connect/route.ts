import type { NextRequest } from 'next/server';

import { handleBridgeConnect } from '@/lib/tvbox/admin';

export const runtime = 'nodejs';

export function POST(request: NextRequest) {
  return handleBridgeConnect(request);
}
