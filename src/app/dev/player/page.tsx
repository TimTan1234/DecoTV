import { notFound } from 'next/navigation';

import DevPlayerClient from './DevPlayerClient';

// 仅开发环境可用的播放器调试页，生产环境返回 404
export default function DevPlayerPage() {
  if (process.env.NODE_ENV === 'production') {
    notFound();
  }
  return <DevPlayerClient />;
}
