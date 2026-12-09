'use client';

import { ExternalLink } from 'lucide-react';
import { useState } from 'react';

export const DOUBAN_DATA_SOURCE_OPTIONS = [
  { value: 'auto', label: '智能自动（推荐）' },
  { value: 'direct', label: '直连（服务器直接请求豆瓣）' },
  { value: 'server', label: '服务器代理' },
  { value: 'cors-proxy-zwei', label: 'Cors Proxy By Zwei' },
  {
    value: 'cmliussss-cdn-tencent',
    label: '豆瓣 CDN By CMLiussss（腾讯云）',
  },
  { value: 'cmliussss-cdn-ali', label: '豆瓣 CDN By CMLiussss（阿里云）' },
  { value: 'custom', label: '自定义代理' },
] as const;

export const DOUBAN_IMAGE_PROXY_OPTIONS = [
  { value: 'auto', label: '智能自动（推荐）' },
  { value: 'direct', label: '直连（浏览器直接请求豆瓣）' },
  { value: 'server', label: '服务器代理（由服务器代理请求豆瓣）' },
  { value: 'img3', label: '豆瓣官方精品 CDN（阿里云）' },
  {
    value: 'cmliussss-cdn-tencent',
    label: '豆瓣 CDN By CMLiussss（腾讯云）',
  },
  { value: 'cmliussss-cdn-ali', label: '豆瓣 CDN By CMLiussss（阿里云）' },
  { value: 'custom', label: '自定义代理' },
] as const;

function getThanksInfo(source: string): { text: string; url: string } | null {
  switch (source) {
    case 'cors-proxy-zwei':
      return { text: 'Thanks to @Zwei', url: 'https://github.com/bestzwei' };
    case 'cmliussss-cdn-tencent':
    case 'cmliussss-cdn-ali':
      return { text: 'Thanks to @CMLiussss', url: 'https://github.com/cmliu' };
    default:
      return null;
  }
}

interface DoubanProxySectionProps {
  doubanDataSource: string;
  doubanProxyUrl: string;
  doubanImageProxyType: string;
  doubanImageProxyUrl: string;
  onDataSourceChange: (value: string) => void;
  onProxyUrlChange: (value: string) => void;
  onImageProxyTypeChange: (value: string) => void;
  onImageProxyUrlChange: (value: string) => void;
}

export function DoubanProxySection({
  doubanDataSource,
  doubanProxyUrl,
  doubanImageProxyType,
  doubanImageProxyUrl,
  onDataSourceChange,
  onProxyUrlChange,
  onImageProxyTypeChange,
  onImageProxyUrlChange,
}: DoubanProxySectionProps) {
  const [dataTestResult, setDataTestResult] = useState('');
  const [imageTestResult, setImageTestResult] = useState('');
  const [testingTarget, setTestingTarget] = useState<'data' | 'image' | null>(
    null,
  );

  const handleTestProxy = async (target: 'data' | 'image') => {
    const params = new URLSearchParams({
      target,
      proxyType: target === 'data' ? doubanDataSource : doubanImageProxyType,
      proxyUrl: target === 'data' ? doubanProxyUrl : doubanImageProxyUrl,
    });

    setTestingTarget(target);
    try {
      const response = await fetch(`/api/douban/health?${params.toString()}`, {
        cache: 'no-store',
      });
      const result: {
        ok?: boolean;
        provider?: string;
        durationMs?: number;
        error?: string;
        attempts?: Array<{ ok?: boolean; reason?: string }>;
      } = await response.json().catch(() => ({}));
      const attempts = Array.isArray(result.attempts) ? result.attempts : [];
      const firstFailure = attempts.find((item) => !item.ok);
      const message = result.ok
        ? `成功：${result.provider}，${Math.round(result.durationMs || 0)}ms`
        : `失败：${firstFailure?.reason || result.error || '未知错误'}`;

      if (target === 'data') {
        setDataTestResult(message);
      } else {
        setImageTestResult(message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '检测失败';
      if (target === 'data') {
        setDataTestResult(message);
      } else {
        setImageTestResult(message);
      }
    } finally {
      setTestingTarget(null);
    }
  };

  const dataThanks = getThanksInfo(doubanDataSource);
  const imageThanks = getThanksInfo(doubanImageProxyType);

  return (
    <div className='space-y-5'>
      {/* 豆瓣数据代理 */}
      <div className='space-y-2.5'>
        <div className='flex items-start justify-between gap-3'>
          <div>
            <h3 className='text-sm font-medium text-[var(--ink-primary)]'>
              豆瓣数据代理
            </h3>
            <p className='mt-0.5 text-xs text-[var(--ink-muted)]'>
              选择获取豆瓣数据的方式
            </p>
          </div>
          <button
            type='button'
            onClick={() => handleTestProxy('data')}
            disabled={testingTarget === 'data'}
            className='shrink-0 rounded-full border border-[var(--border-subtle)] bg-white/[0.06] px-3 py-1 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-white/[0.1] disabled:opacity-50'
          >
            {testingTarget === 'data' ? '检测中...' : '检测数据代理'}
          </button>
        </div>

        {dataTestResult && (
          <p className='tabular-nums text-xs text-[var(--ink-secondary)]'>
            {dataTestResult}
          </p>
        )}

        <select
          aria-label='豆瓣数据代理'
          value={doubanDataSource}
          onChange={(e) => onDataSourceChange(e.target.value)}
          className='w-full rounded-xl border border-[var(--border-subtle)] bg-white/[0.05] px-3 py-2.5 text-sm text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] focus:border-[var(--border-strong)]'
        >
          {DOUBAN_DATA_SOURCE_OPTIONS.map((option) => (
            <option
              key={option.value}
              value={option.value}
              className='bg-[#181a20] text-[var(--ink-primary)]'
            >
              {option.label}
            </option>
          ))}
        </select>

        {dataThanks && (
          <a
            href={dataThanks.url}
            target='_blank'
            rel='noopener noreferrer'
            className='inline-flex items-center gap-1 text-xs text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-secondary)]'
          >
            <span>{dataThanks.text}</span>
            <ExternalLink className='h-3 w-3' aria-hidden='true' />
          </a>
        )}

        {doubanDataSource === 'custom' && (
          <div className='space-y-1.5 pt-1'>
            <label
              htmlFor='douban-proxy-url'
              className='block text-xs font-medium text-[var(--ink-secondary)]'
            >
              豆瓣代理地址
            </label>
            <input
              id='douban-proxy-url'
              type='text'
              value={doubanProxyUrl}
              onChange={(e) => onProxyUrlChange(e.target.value)}
              placeholder='例如: https://proxy.example.com/fetch?url='
              className='w-full rounded-xl border border-[var(--border-subtle)] bg-white/[0.05] px-3 py-2 text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] hover:border-[var(--border-strong)]'
            />
          </div>
        )}
      </div>

      <div className='border-t border-[var(--border-subtle)]' />

      {/* 豆瓣图片代理 */}
      <div className='space-y-2.5'>
        <div className='flex items-start justify-between gap-3'>
          <div>
            <h3 className='text-sm font-medium text-[var(--ink-primary)]'>
              豆瓣图片代理
            </h3>
            <p className='mt-0.5 text-xs text-[var(--ink-muted)]'>
              选择获取豆瓣图片的方式
            </p>
          </div>
          <button
            type='button'
            onClick={() => handleTestProxy('image')}
            disabled={testingTarget === 'image'}
            className='shrink-0 rounded-full border border-[var(--border-subtle)] bg-white/[0.06] px-3 py-1 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-white/[0.1] disabled:opacity-50'
          >
            {testingTarget === 'image' ? '检测中...' : '检测图片代理'}
          </button>
        </div>

        {imageTestResult && (
          <p className='tabular-nums text-xs text-[var(--ink-secondary)]'>
            {imageTestResult}
          </p>
        )}

        <select
          aria-label='豆瓣图片代理'
          value={doubanImageProxyType}
          onChange={(e) => onImageProxyTypeChange(e.target.value)}
          className='w-full rounded-xl border border-[var(--border-subtle)] bg-white/[0.05] px-3 py-2.5 text-sm text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] focus:border-[var(--border-strong)]'
        >
          {DOUBAN_IMAGE_PROXY_OPTIONS.map((option) => (
            <option
              key={option.value}
              value={option.value}
              className='bg-[#181a20] text-[var(--ink-primary)]'
            >
              {option.label}
            </option>
          ))}
        </select>

        {imageThanks && (
          <a
            href={imageThanks.url}
            target='_blank'
            rel='noopener noreferrer'
            className='inline-flex items-center gap-1 text-xs text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-secondary)]'
          >
            <span>{imageThanks.text}</span>
            <ExternalLink className='h-3 w-3' aria-hidden='true' />
          </a>
        )}

        {doubanImageProxyType === 'custom' && (
          <div className='space-y-1.5 pt-1'>
            <label
              htmlFor='douban-image-proxy-url'
              className='block text-xs font-medium text-[var(--ink-secondary)]'
            >
              豆瓣图片代理地址
            </label>
            <input
              id='douban-image-proxy-url'
              type='text'
              value={doubanImageProxyUrl}
              onChange={(e) => onImageProxyUrlChange(e.target.value)}
              placeholder='例如: https://proxy.example.com/fetch?url='
              className='w-full rounded-xl border border-[var(--border-subtle)] bg-white/[0.05] px-3 py-2 text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] hover:border-[var(--border-strong)]'
            />
          </div>
        )}
      </div>
    </div>
  );
}
