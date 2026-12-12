'use client';

import { Check, RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';

import { deviceHistoryEnabled, setDeviceHistory } from '@/lib/db.client';
import { useModalVariant } from '@/hooks/useModalVariant';

import { Modal } from '@/components/ui/Modal';

import { DoubanProxySection } from './DoubanProxySection';

type BufferMode = 'standard' | 'enhanced' | 'max';

interface RuntimeConfigShape {
  DOUBAN_PROXY_TYPE?: string;
  DOUBAN_PROXY?: string;
  DOUBAN_IMAGE_PROXY_TYPE?: string;
  DOUBAN_IMAGE_PROXY?: string;
  FLUID_SEARCH?: boolean;
}

const BUFFER_MODE_OPTIONS: Array<{
  value: BufferMode;
  label: string;
  description: string;
}> = [
  {
    value: 'standard',
    label: '默认模式',
    description: '标准缓冲设置，适合网络稳定的环境',
  },
  {
    value: 'enhanced',
    label: '增强模式',
    description: '1.5 倍缓冲，适合偶尔卡顿的网络环境',
  },
  {
    value: 'max',
    label: '强力模式',
    description: '3 倍大缓冲，起播稍慢但播放更流畅',
  },
];

function getRuntimeConfig(): RuntimeConfigShape {
  if (typeof window === 'undefined') return {};
  return (
    (window as typeof window & { RUNTIME_CONFIG?: RuntimeConfigShape })
      .RUNTIME_CONFIG || {}
  );
}

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
}

export function SettingsModal({ open, onClose }: SettingsModalProps) {
  const modalVariant = useModalVariant();

  const [defaultAggregateSearch, setDefaultAggregateSearch] = useState(true);
  const [doubanDataSource, setDoubanDataSource] = useState(
    'cmliussss-cdn-tencent',
  );
  const [doubanProxyUrl, setDoubanProxyUrl] = useState('');
  const [doubanImageProxyType, setDoubanImageProxyType] = useState(
    'cmliussss-cdn-tencent',
  );
  const [doubanImageProxyUrl, setDoubanImageProxyUrl] = useState('');
  const [deviceOnly, setDeviceOnly] = useState(false);
  const [enableOptimization, setEnableOptimization] = useState(true);
  const [fluidSearch, setFluidSearch] = useState(true);
  const [playerBufferMode, setPlayerBufferMode] =
    useState<BufferMode>('standard');

  useEffect(() => {
    const runtimeConfig = getRuntimeConfig();

    setDeviceOnly(deviceHistoryEnabled());
    const savedAggregateSearch = localStorage.getItem('defaultAggregateSearch');
    if (savedAggregateSearch !== null) {
      try {
        setDefaultAggregateSearch(Boolean(JSON.parse(savedAggregateSearch)));
      } catch {
        setDefaultAggregateSearch(true);
      }
    }

    const savedDoubanDataSource = localStorage.getItem('doubanDataSource');
    const defaultDoubanProxyType = runtimeConfig.DOUBAN_PROXY_TYPE || 'auto';
    setDoubanDataSource(
      savedDoubanDataSource !== null
        ? savedDoubanDataSource
        : defaultDoubanProxyType,
    );

    const savedDoubanProxyUrl = localStorage.getItem('doubanProxyUrl');
    const defaultDoubanProxy = runtimeConfig.DOUBAN_PROXY || '';
    setDoubanProxyUrl(
      savedDoubanProxyUrl !== null ? savedDoubanProxyUrl : defaultDoubanProxy,
    );

    const savedDoubanImageProxyType = localStorage.getItem(
      'doubanImageProxyType',
    );
    const defaultDoubanImageProxyType =
      runtimeConfig.DOUBAN_IMAGE_PROXY_TYPE || 'auto';
    setDoubanImageProxyType(
      savedDoubanImageProxyType !== null
        ? savedDoubanImageProxyType
        : defaultDoubanImageProxyType,
    );

    const savedDoubanImageProxyUrl = localStorage.getItem(
      'doubanImageProxyUrl',
    );
    const defaultDoubanImageProxyUrl = runtimeConfig.DOUBAN_IMAGE_PROXY || '';
    setDoubanImageProxyUrl(
      savedDoubanImageProxyUrl !== null
        ? savedDoubanImageProxyUrl
        : defaultDoubanImageProxyUrl,
    );

    const savedEnableOptimization = localStorage.getItem('enableOptimization');
    if (savedEnableOptimization !== null) {
      try {
        setEnableOptimization(Boolean(JSON.parse(savedEnableOptimization)));
      } catch {
        setEnableOptimization(true);
      }
    }

    const savedFluidSearch = localStorage.getItem('fluidSearch');
    const defaultFluidSearch = runtimeConfig.FLUID_SEARCH !== false;
    if (savedFluidSearch !== null) {
      try {
        setFluidSearch(Boolean(JSON.parse(savedFluidSearch)));
      } catch {
        setFluidSearch(defaultFluidSearch);
      }
    } else {
      setFluidSearch(defaultFluidSearch);
    }

    const savedBufferMode = localStorage.getItem('playerBufferMode');
    if (
      savedBufferMode === 'standard' ||
      savedBufferMode === 'enhanced' ||
      savedBufferMode === 'max'
    ) {
      setPlayerBufferMode(savedBufferMode);
    }
  }, [open]);

  const handleAggregateToggle = (value: boolean) => {
    setDefaultAggregateSearch(value);
    localStorage.setItem('defaultAggregateSearch', JSON.stringify(value));
  };

  const handleOptimizationToggle = (value: boolean) => {
    setEnableOptimization(value);
    localStorage.setItem('enableOptimization', JSON.stringify(value));
  };

  const handleFluidSearchToggle = (value: boolean) => {
    setFluidSearch(value);
    localStorage.setItem('fluidSearch', JSON.stringify(value));
  };

  const handleBufferModeChange = (value: BufferMode) => {
    setPlayerBufferMode(value);
    localStorage.setItem('playerBufferMode', value);
  };

  const handleDoubanDataSourceChange = (value: string) => {
    setDoubanDataSource(value);
    localStorage.setItem('doubanDataSource', value);
    window.dispatchEvent(new CustomEvent('doubanProxyChanged'));
  };

  const handleDoubanProxyUrlChange = (value: string) => {
    setDoubanProxyUrl(value);
    localStorage.setItem('doubanProxyUrl', value);
    window.dispatchEvent(new CustomEvent('doubanProxyChanged'));
  };

  const handleDoubanImageProxyTypeChange = (value: string) => {
    setDoubanImageProxyType(value);
    localStorage.setItem('doubanImageProxyType', value);
    window.dispatchEvent(new CustomEvent('doubanProxyChanged'));
  };

  const handleDoubanImageProxyUrlChange = (value: string) => {
    setDoubanImageProxyUrl(value);
    localStorage.setItem('doubanImageProxyUrl', value);
    window.dispatchEvent(new CustomEvent('doubanProxyChanged'));
  };

  const handleResetSettings = () => {
    const runtimeConfig = getRuntimeConfig();
    const defaultDoubanProxyType =
      runtimeConfig.DOUBAN_PROXY_TYPE || 'cmliussss-cdn-tencent';
    const defaultDoubanProxy = runtimeConfig.DOUBAN_PROXY || '';
    const defaultDoubanImageProxyType =
      runtimeConfig.DOUBAN_IMAGE_PROXY_TYPE || 'cmliussss-cdn-tencent';
    const defaultDoubanImageProxyUrl = runtimeConfig.DOUBAN_IMAGE_PROXY || '';
    const defaultFluidSearch = runtimeConfig.FLUID_SEARCH !== false;

    setDefaultAggregateSearch(true);
    setEnableOptimization(true);
    setFluidSearch(defaultFluidSearch);
    setDoubanProxyUrl(defaultDoubanProxy);
    setDoubanDataSource(defaultDoubanProxyType);
    setDoubanImageProxyType(defaultDoubanImageProxyType);
    setDoubanImageProxyUrl(defaultDoubanImageProxyUrl);
    setPlayerBufferMode('standard');

    localStorage.setItem('defaultAggregateSearch', JSON.stringify(true));
    localStorage.setItem('enableOptimization', JSON.stringify(true));
    localStorage.setItem('fluidSearch', JSON.stringify(defaultFluidSearch));
    localStorage.setItem('doubanProxyUrl', defaultDoubanProxy);
    localStorage.setItem('doubanDataSource', defaultDoubanProxyType);
    localStorage.setItem('doubanImageProxyType', defaultDoubanImageProxyType);
    localStorage.setItem('doubanImageProxyUrl', defaultDoubanImageProxyUrl);
    localStorage.setItem('playerBufferMode', 'standard');
    window.dispatchEvent(new CustomEvent('doubanProxyChanged'));
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      variant={modalVariant}
      title={
        <div className='flex items-center gap-3'>
          <span>本地设置</span>
          <button
            type='button'
            onClick={handleResetSettings}
            className='inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-white/[0.04] px-2.5 py-0.5 text-xs font-normal text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]'
            title='重置为默认设置'
          >
            <RotateCcw className='h-3 w-3' aria-hidden='true' />
            <span>恢复默认</span>
          </button>
        </div>
      }
      className='md:w-[min(36rem,calc(100vw-2rem))]'
    >
      <div className='space-y-6'>
        <DoubanProxySection
          doubanDataSource={doubanDataSource}
          doubanProxyUrl={doubanProxyUrl}
          doubanImageProxyType={doubanImageProxyType}
          doubanImageProxyUrl={doubanImageProxyUrl}
          onDataSourceChange={handleDoubanDataSourceChange}
          onProxyUrlChange={handleDoubanProxyUrlChange}
          onImageProxyTypeChange={handleDoubanImageProxyTypeChange}
          onImageProxyUrlChange={handleDoubanImageProxyUrlChange}
        />

        <div className='border-t border-[var(--border-subtle)]' />

        {/* 开关项 */}
        <div className='space-y-4'>
          <ToggleRow
            title='默认聚合搜索结果'
            description='搜索时默认按标题和年份聚合显示结果'
            checked={defaultAggregateSearch}
            onChange={handleAggregateToggle}
          />
          <ToggleRow
            title='本机独立观看记录'
            description='共用账号时可开启。观看记录只保存在此浏览器，关闭后恢复账号记录，两份记录互不覆盖。'
            checked={deviceOnly}
            onChange={(value) => {
              setDeviceOnly(value);
              void setDeviceHistory(value).catch(() =>
                setDeviceOnly(deviceHistoryEnabled()),
              );
            }}
          />
          <ToggleRow
            title='优选和测速'
            description='如出现播放器劫持问题可关闭'
            checked={enableOptimization}
            onChange={handleOptimizationToggle}
          />
          <ToggleRow
            title='流式搜索输出'
            description='启用搜索结果实时流式输出，关闭后使用传统一次性搜索'
            checked={fluidSearch}
            onChange={handleFluidSearchToggle}
          />
        </div>

        <div className='border-t border-[var(--border-subtle)]' />

        {/* 播放缓冲优化 */}
        <div className='space-y-3'>
          <div>
            <h3 className='text-sm font-medium text-[var(--ink-primary)]'>
              播放缓冲优化
            </h3>
            <p className='mt-0.5 text-xs text-[var(--ink-muted)]'>
              根据网络环境选择合适的缓冲模式，减少播放卡顿
            </p>
          </div>
          <div className='space-y-2'>
            {BUFFER_MODE_OPTIONS.map((option) => {
              const isSelected = playerBufferMode === option.value;
              return (
                <button
                  key={option.value}
                  type='button'
                  onClick={() => handleBufferModeChange(option.value)}
                  aria-pressed={isSelected}
                  className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-3 text-left transition-colors ${
                    isSelected
                      ? 'border-transparent bg-[var(--action)] text-[var(--action-ink)]'
                      : 'border-[var(--border-subtle)] bg-white/[0.03] text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-white/[0.06]'
                  }`}
                >
                  <div className='min-w-0'>
                    <div className='text-sm font-semibold'>{option.label}</div>
                    <p
                      className={`mt-0.5 text-xs ${
                        isSelected
                          ? 'text-[var(--action-ink)]/75'
                          : 'text-[var(--ink-muted)]'
                      }`}
                    >
                      {option.description}
                    </p>
                  </div>
                  {isSelected && (
                    <Check className='h-4 w-4 shrink-0' aria-hidden='true' />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <p className='border-t border-[var(--border-subtle)] pt-3 text-center text-xs text-[var(--ink-muted)]'>
          这些设置保存在本地浏览器中
        </p>
      </div>
    </Modal>
  );
}

interface ToggleRowProps {
  title: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

function ToggleRow({ title, description, checked, onChange }: ToggleRowProps) {
  return (
    <label className='flex cursor-pointer items-center justify-between gap-4'>
      <div className='min-w-0'>
        <div className='text-sm font-medium text-[var(--ink-primary)]'>
          {title}
        </div>
        <p className='mt-0.5 text-xs text-[var(--ink-muted)]'>{description}</p>
      </div>
      <div className='relative shrink-0'>
        <input
          type='checkbox'
          className='peer sr-only'
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
        />
        <div className='h-6 w-11 rounded-full bg-white/15 transition-colors peer-checked:bg-[var(--action)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--accent)]' />
        <div className='absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-[var(--ink-primary)] transition-transform peer-checked:translate-x-5 peer-checked:bg-[var(--action-ink)]' />
      </div>
    </label>
  );
}
