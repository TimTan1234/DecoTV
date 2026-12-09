'use client';

import { type MutableRefObject, useEffect, useRef } from 'react';

import { type SearchResult } from '@/lib/types';

// Wake Lock API 类型声明
export interface PlayWakeLockSentinel {
  released: boolean;
  release(): Promise<void>;
}

interface UsePlayKeyboardAndWakeLockOptions {
  detailRef: MutableRefObject<SearchResult | null>;
  currentEpisodeIndexRef: MutableRefObject<number>;
  onPreviousEpisode: () => void;
  onNextEpisode: () => void;
}

export function usePlayKeyboardAndWakeLock({
  detailRef,
  currentEpisodeIndexRef,
  onPreviousEpisode,
  onNextEpisode,
}: UsePlayKeyboardAndWakeLockOptions) {
  const wakeLockRef = useRef<PlayWakeLockSentinel | null>(null);
  const handlersRef = useRef({ onPreviousEpisode, onNextEpisode });
  handlersRef.current = { onPreviousEpisode, onNextEpisode };

  const requestWakeLock = async () => {
    try {
      if ('wakeLock' in navigator && navigator.wakeLock) {
        wakeLockRef.current = await navigator.wakeLock.request('screen');
        // eslint-disable-next-line no-console
        console.log('Wake Lock 已启用');
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('Wake Lock 请求失败:', err);
    }
  };

  const releaseWakeLock = async () => {
    try {
      if (wakeLockRef.current) {
        await wakeLockRef.current.release();
        wakeLockRef.current = null;
        // eslint-disable-next-line no-console
        console.log('Wake Lock 已释放');
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('Wake Lock 释放失败:', err);
    }
  };

  useEffect(() => {
    const handleKeyboardShortcuts = (e: KeyboardEvent) => {
      // 忽略输入框中的按键事件
      if (
        (e.target as HTMLElement).tagName === 'INPUT' ||
        (e.target as HTMLElement).tagName === 'TEXTAREA'
      ) {
        return;
      }

      // 播放/暂停、快进快退、音量、全屏、? 等快捷键在 DecoPlayer 内部处理，
      // 这里只保留页面级的换集快捷键。

      // Alt + 左箭头 = 上一集
      if (e.altKey && e.key === 'ArrowLeft') {
        if (detailRef.current && currentEpisodeIndexRef.current > 0) {
          handlersRef.current.onPreviousEpisode();
          e.preventDefault();
        }
      }

      // Alt + 右箭头 = 下一集
      if (e.altKey && e.key === 'ArrowRight') {
        const d = detailRef.current;
        const idx = currentEpisodeIndexRef.current;
        if (d && idx < d.episodes.length - 1) {
          handlersRef.current.onNextEpisode();
          e.preventDefault();
        }
      }
    };

    document.addEventListener('keydown', handleKeyboardShortcuts);
    return () => {
      document.removeEventListener('keydown', handleKeyboardShortcuts);
    };
  }, [currentEpisodeIndexRef, detailRef]);

  return {
    requestWakeLock,
    releaseWakeLock,
  };
}
