import { useEffect, useState } from 'react';

import type { PlaybackRuntime } from '@/lib/playback-runtime';

export default function PlaybackActivity() {
  const [stats, setStats] = useState<ReturnType<
    PlaybackRuntime['snapshot']
  > | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    async function refresh() {
      if (document.hidden) return;
      try {
        const response = await fetch('/api/admin/playback', {
          cache: 'no-store',
          signal: controller.signal,
        });
        setStats(response.ok ? await response.json() : null);
      } catch {
        if (!controller.signal.aborted) setStats(null);
      }
    }
    void refresh();
    const timer = setInterval(refresh, 10000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, []);
  if (!stats) return null;
  return (
    <section className='rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-4'>
      <h3 className='font-semibold'>播放与测速</h3>
      <dl className='my-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4'>
        {[
          ['播放账号', stats.users],
          ['活跃窗口', stats.sessions],
          [
            '分片下载速率',
            stats.measured ? stats.mbps.toFixed(2) + ' Mbps' : '—',
          ],
          ['测速中 / 排队', stats.running + ' / ' + stats.queued],
        ].map(([label, value]) => (
          <div key={label}>
            <dt className='text-[var(--ink-secondary)]'>{label}</dt>
            <dd className='text-lg font-semibold tabular-nums'>{value}</dd>
          </div>
        ))}
      </dl>
      <p className='text-xs leading-5 text-[var(--ink-secondary)]'>
        每 10 秒刷新，近 30 秒有上报的窗口中，{stats.starting} 个正在起播，
        {stats.waiting} 个正在缓冲。速率来自 {stats.measured} 个 HLS
        窗口，含直连流量。服务启动后命中缓存 {stats.hits} 次，合并测速{' '}
        {stats.merged} 次。
      </p>
    </section>
  );
}
