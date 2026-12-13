import type { NextRequest } from 'next/server';

import { handleTvbox } from '@/lib/tvbox/admin';

export const runtime = 'nodejs';

export function POST(request: NextRequest) {
  return handleTvbox(request, 'preview');
}
