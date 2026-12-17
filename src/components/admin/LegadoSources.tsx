'use client';

import { useEffect, useState } from 'react';

import type { AdminConfig } from '@/lib/admin.types';

import { buttonStyles } from './styles';

const endpoint = '/api/admin/legado';
export default function LegadoSources({
  sources = [],
  refreshConfig,
}: {
  sources: AdminConfig['LegadoSources'];
  refreshConfig: () => Promise<void>;
}) {
  const [configured, setConfigured] = useState(false);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { signal: controller.signal })
      .then((res) => res.json())
      .then((data) => setConfigured(data.configured === true))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  async function update(id?: string) {
    setBusy(true);
    setMessage('');
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          id ? { action: 'remove', id } : { action: 'import', url: url.trim() },
        ),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setMessage(data.error || '操作失败');
        return;
      }
      if (!id) setUrl('');
      await refreshConfig();
      setMessage(id ? '已移除书源' : '已导入，可通过搜索选择该书源');
    } catch {
      setMessage('请求失败，请刷新后检查书源列表');
    } finally {
      setBusy(false);
    }
  }
  if (!configured && !sources.length) return null;
  return (
    <section className='space-y-3 rounded-lg border border-[var(--border-subtle)] p-4'>
      <h3 className='font-semibold'>Legado 影视书源</h3>
      <p className='text-sm text-[var(--ink-secondary)]'>
        {configured
          ? '仅支持服务端已审核的 Yiove 视频书源。导入后可手动选源播放。'
          : '未配置 Legado Bridge，现有书源暂不可用。'}
      </p>
      {configured && (
        <div className='flex flex-wrap gap-2'>
          <input
            type='url'
            aria-label='Yiove 书源链接'
            placeholder='粘贴 Yiove 单条书源链接'
            className='min-w-0 flex-auto rounded-lg border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm'
            value={url}
            disabled={busy}
            onChange={(e) => setUrl(e.target.value)}
          />
          <button
            type='button'
            className={buttonStyles.primary}
            disabled={busy || !url.trim()}
            onClick={() => update()}
          >
            导入书源
          </button>
        </div>
      )}
      {sources.map((source) => (
        <div
          key={source.id}
          className='flex items-center justify-between gap-3 text-sm'
        >
          <span>{source.name}</span>
          <button
            type='button'
            className={buttonStyles.secondarySmall}
            disabled={busy}
            onClick={() => update(source.id)}
          >
            移除
          </button>
        </div>
      ))}
      <p role='status' className='text-sm'>
        {busy ? '正在处理…' : message}
      </p>
    </section>
  );
}
