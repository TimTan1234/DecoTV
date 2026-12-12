'use client';

import { type MutableRefObject, useEffect, useRef, useState } from 'react';

import {
  deleteSkipConfig,
  getSkipConfig,
  saveSkipConfig,
} from '@/lib/db.client';
import { type SearchResult } from '@/lib/types';

import type { DecoPlayerHandle } from '@/components/player/types';

export interface SkipConfig {
  enable: boolean;
  intro_time: number;
  outro_time: number;
  preset_id?: string;
  preset_name?: string;
  preset_category?:
    | '通用'
    | '动漫'
    | '欧美剧'
    | '日剧'
    | '韩剧'
    | '综艺'
    | '纪录片';
  preset_pinned?: boolean;
}

export function formatSkipTime(seconds: number): string {
  if (seconds === 0) return '00:00';

  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainingSeconds = Math.round(seconds % 60);

  if (hours === 0) {
    // 不到一小时，格式为 00:00
    return `${minutes.toString().padStart(2, '0')}:${remainingSeconds
      .toString()
      .padStart(2, '0')}`;
  }

  // 超过一小时，格式为 00:00:00
  return `${hours.toString().padStart(2, '0')}:${minutes
    .toString()
    .padStart(2, '0')}:${remainingSeconds.toString().padStart(2, '0')}`;
}

interface UseSkipConfigOptions {
  currentSource: string;
  currentId: string;
  currentSourceRef: MutableRefObject<string>;
  currentIdRef: MutableRefObject<string>;
  currentEpisodeIndexRef: MutableRefObject<number>;
  detailRef: MutableRefObject<SearchResult | null>;
  playerRef: MutableRefObject<DecoPlayerHandle | null>;
  showToast: (message: string, type?: 'success' | 'error' | 'info') => void;
  onNextEpisode: () => void;
}

export function useSkipConfig({
  currentSource,
  currentId,
  currentSourceRef,
  currentIdRef,
  currentEpisodeIndexRef,
  detailRef,
  playerRef,
  showToast,
  onNextEpisode,
}: UseSkipConfigOptions) {
  const [skipConfig, setSkipConfig] = useState<SkipConfig>({
    enable: false,
    intro_time: 0,
    outro_time: 0,
    preset_id: undefined,
    preset_name: undefined,
    preset_category: undefined,
    preset_pinned: undefined,
  });
  const skipConfigRef = useRef(skipConfig);
  useEffect(() => {
    skipConfigRef.current = skipConfig;
  }, [
    skipConfig,
    skipConfig.enable,
    skipConfig.intro_time,
    skipConfig.outro_time,
  ]);

  // 跳过检查的时间间隔控制
  const lastSkipCheckRef = useRef(0);

  // 跳过片头片尾设置面板状态
  const [isSkipConfigPanelOpen, setIsSkipConfigPanelOpen] = useState(false);

  // 跳过片头片尾配置处理
  useEffect(() => {
    const initSkipConfig = async () => {
      if (!currentSource || !currentId) return;

      try {
        // 首先从 localStorage 读取
        const storageKey = `skip_config_${currentSource}_${currentId}`;
        const localConfig = localStorage.getItem(storageKey);

        if (localConfig) {
          const config = JSON.parse(localConfig);
          setSkipConfig(config);
          // eslint-disable-next-line no-console
          console.log('从 localStorage 恢复跳过配置:', config);
        } else {
          // 如果 localStorage 没有，再尝试从数据库读取
          const config = await getSkipConfig(currentSource, currentId);
          if (config) {
            setSkipConfig(config);
            // 同步到 localStorage
            localStorage.setItem(storageKey, JSON.stringify(config));
          }
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('读取跳过片头片尾配置失败:', err);
      }
    };

    initSkipConfig();
  }, [currentSource, currentId]);

  const handleSkipConfigChange = async (newConfig: SkipConfig) => {
    if (!currentSourceRef.current || !currentIdRef.current) return;

    try {
      setSkipConfig(newConfig);

      // 保存到 localStorage 用于持久化
      const storageKey = `skip_config_${currentSourceRef.current}_${currentIdRef.current}`;
      localStorage.setItem(storageKey, JSON.stringify(newConfig));

      if (!newConfig.enable && !newConfig.intro_time && !newConfig.outro_time) {
        await deleteSkipConfig(currentSourceRef.current, currentIdRef.current);
        localStorage.removeItem(storageKey);
        showToast('已清除跳过设置', 'info');
      } else {
        await saveSkipConfig(
          currentSourceRef.current,
          currentIdRef.current,
          newConfig,
        );

        // 显示 Toast 通知
        const introText =
          newConfig.intro_time > 0
            ? `片头: ${formatSkipTime(newConfig.intro_time)}`
            : '';
        const outroText =
          newConfig.outro_time < 0
            ? `片尾: 提前 ${formatSkipTime(Math.abs(newConfig.outro_time))}`
            : '';
        const separator = introText && outroText ? '\n' : '';
        const message = newConfig.enable
          ? `跳过设置已保存\n${introText}${separator}${outroText}`
          : '跳过功能已关闭';

        showToast(message, 'success');
      }
      // eslint-disable-next-line no-console
      console.log('跳过片头片尾配置已保存:', newConfig);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('保存跳过片头片尾配置失败:', err);
      showToast('保存失败，请重试', 'error');
    }
  };

  const migrateSkipConfig = async (
    prevSource: string,
    prevId: string,
    newSource: string,
    newId: string,
  ) => {
    if (!prevSource || !prevId) return;
    try {
      const config = skipConfigRef.current;
      if (!config.enable && !config.intro_time && !config.outro_time) return;
      if (await getSkipConfig(newSource, newId)) return;
      await saveSkipConfig(newSource, newId, config);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('复制跳过片头片尾配置失败:', err);
    }
  };

  const checkAndApplySkip = (
    currentTime: number,
    duration: number,
    now: number,
  ) => {
    const player = playerRef.current;
    if (!player) return;

    // 跳过片头片尾，检查频率限制为 1.5 秒一次
    const skip = skipConfigRef.current;
    if (skip.enable && now - lastSkipCheckRef.current >= 1500) {
      lastSkipCheckRef.current = now;

      // 跳过片头
      if (
        skip.intro_time > 0 &&
        currentTime < skip.intro_time &&
        currentTime > 0.5 // 避免刚开始播放就触发
      ) {
        // eslint-disable-next-line no-console
        console.log('跳过片头: 从', currentTime, '跳到', skip.intro_time);
        player.currentTime = skip.intro_time;
        player.notice(`已跳过片头，跳到 ${formatSkipTime(skip.intro_time)}`);
      }

      // 跳过片尾
      if (
        skip.outro_time < 0 &&
        duration > 0 &&
        currentTime >= duration + skip.outro_time &&
        currentTime < duration - 1 // 避免在最后一秒重复触发
      ) {
        // eslint-disable-next-line no-console
        console.log('跳过片尾: 在', currentTime, '触发跳转');
        if (
          currentEpisodeIndexRef.current <
          (detailRef.current?.episodes?.length || 1) - 1
        ) {
          player.notice('已跳过片尾，自动播放下一集');
          setTimeout(() => {
            onNextEpisode();
          }, 500);
        } else {
          player.notice('已跳过片尾（已是最后一集）');
          player.pause();
        }
      }
    }
  };

  return {
    skipConfig,
    skipConfigRef,
    isSkipConfigPanelOpen,
    setIsSkipConfigPanelOpen,
    handleSkipConfigChange,
    migrateSkipConfig,
    checkAndApplySkip,
  };
}
