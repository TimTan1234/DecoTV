'use client';

import { type MutableRefObject, useEffect, useRef, useState } from 'react';

import {
  deleteFavorite,
  deletePlayRecord,
  generateStorageKey,
  getAllFavorites,
  getAllPlayRecords,
  saveFavorite,
  savePlayRecord,
  subscribeToDataUpdates,
} from '@/lib/db.client';
import {
  findMatchingFavoriteKeys,
  splitFavoriteKey,
} from '@/lib/favorite-match';
import { type SearchResult } from '@/lib/types';

import type { DecoPlayerHandle } from '@/components/player/types';

export function isPrivateLibrarySource(source: string): boolean {
  return source === 'private_library';
}

export function getPlayRecordStorageSource(source: string): string {
  if (!isPrivateLibrarySource(source)) {
    return source;
  }

  return 'private_library';
}

interface UsePlayPersistenceOptions {
  currentSource: string;
  currentId: string;
  currentEpisodeIndex: number;
  detail: SearchResult | null;
  videoUrl: string;
  searchTitle: string;
  initialPrivateConnectorId: string;
  initialPrivateSourceItemId: string;
  currentSourceRef: MutableRefObject<string>;
  currentIdRef: MutableRefObject<string>;
  videoTitleRef: MutableRefObject<string>;
  detailRef: MutableRefObject<SearchResult | null>;
  currentEpisodeIndexRef: MutableRefObject<number>;
  playerRef: MutableRefObject<DecoPlayerHandle | null>;
  resumeTimeRef: MutableRefObject<number | null>;
  privateProgressPausedRef: MutableRefObject<boolean>;
  setCurrentEpisodeIndex: (index: number) => void;
  onBeforeUnloadCleanup: () => void;
  onVisibilityHidden: () => void;
  onVisibilityVisible: () => void;
}

export function usePlayPersistence({
  currentSource,
  currentId,
  currentEpisodeIndex,
  detail,
  videoUrl,
  searchTitle,
  initialPrivateConnectorId,
  initialPrivateSourceItemId,
  currentSourceRef,
  currentIdRef,
  videoTitleRef,
  detailRef,
  currentEpisodeIndexRef,
  playerRef,
  resumeTimeRef,
  privateProgressPausedRef,
  setCurrentEpisodeIndex,
  onBeforeUnloadCleanup,
  onVisibilityHidden,
  onVisibilityVisible,
}: UsePlayPersistenceOptions) {
  const [favorited, setFavorited] = useState(false);

  const saveIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const lastSaveTimeRef = useRef<number>(0);
  const privateProgressSyncRef = useRef<number>(0);

  const getPrivatePlaybackIdentity = () => {
    const detailValue = detailRef.current;
    const activeEpisodeUrl =
      detailValue?.episodes?.[currentEpisodeIndexRef.current] || videoUrl;
    let activeEpisodeSourceItemId = '';

    if (typeof window !== 'undefined' && activeEpisodeUrl) {
      try {
        activeEpisodeSourceItemId =
          new URL(activeEpisodeUrl, window.location.origin).searchParams.get(
            'sourceItemId',
          ) || '';
      } catch {
        activeEpisodeSourceItemId = '';
      }
    }

    const connectorId =
      detailValue?.connector_id ||
      initialPrivateConnectorId ||
      currentIdRef.current.split(':')[0];
    const sourceItemId =
      activeEpisodeSourceItemId ||
      detailValue?.source_item_id ||
      initialPrivateSourceItemId;

    return {
      connectorId,
      sourceItemId,
    };
  };

  // 仅在初次挂载时检查播放记录
  useEffect(() => {
    const initFromHistory = async () => {
      if (!currentSource || !currentId) return;

      try {
        const allRecords = await getAllPlayRecords();
        const storageSource = getPlayRecordStorageSource(currentSource);
        const key = generateStorageKey(storageSource, currentId);
        const record = allRecords[key];

        if (record) {
          const targetIndex = record.index - 1;
          const targetTime = record.play_time;

          // 更新当前选集索引
          if (targetIndex !== currentEpisodeIndex) {
            setCurrentEpisodeIndex(targetIndex);
          }

          // 保存待恢复的播放进度，待播放器就绪后跳转
          resumeTimeRef.current = targetTime;
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('读取播放记录失败:', err);
      }
    };

    initFromHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const saveCurrentPlayProgress = async () => {
    if (
      !playerRef.current ||
      !currentSourceRef.current ||
      !currentIdRef.current ||
      !videoTitleRef.current ||
      !detailRef.current?.source_name
    ) {
      return;
    }

    const player = playerRef.current;
    const currentTime = player.currentTime || 0;
    const duration = player.duration || 0;

    // 如果播放时间太短或者视频时长无效，不保存
    if (currentTime < 1 || !duration) {
      return;
    }

    try {
      const storageSource = getPlayRecordStorageSource(
        currentSourceRef.current,
      );

      await savePlayRecord(storageSource, currentIdRef.current, {
        title: videoTitleRef.current,
        source_name: detailRef.current?.source_name || '',
        year: detailRef.current?.year,
        cover: detailRef.current?.poster || '',
        index: currentEpisodeIndexRef.current + 1, // 转换为1基索引
        total_episodes: detailRef.current?.episodes.length || 1,
        play_time: Math.floor(currentTime),
        total_time: Math.floor(duration),
        save_time: Date.now(),
        search_title: searchTitle || videoTitleRef.current,
      });

      if (isPrivateLibrarySource(currentSourceRef.current)) {
        const { connectorId } = getPrivatePlaybackIdentity();
        if (connectorId) {
          try {
            await deletePlayRecord(
              `private-progress:${connectorId}`,
              currentIdRef.current,
            );
          } catch {
            // Ignore legacy cleanup failures.
          }
        }
      }

      lastSaveTimeRef.current = Date.now();
      // eslint-disable-next-line no-console
      console.log('播放进度已保存:', {
        title: videoTitleRef.current,
        episode: currentEpisodeIndexRef.current + 1,
        year: detailRef.current?.year,
        progress: `${Math.floor(currentTime)}/${Math.floor(duration)}`,
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('保存播放进度失败:', err);
    }
  };

  const deletePreviousPlayRecord = async (source: string, id: string) => {
    if (!source || !id) return;
    try {
      const previousStorageSource = getPlayRecordStorageSource(source);
      await deletePlayRecord(previousStorageSource, id);
      // eslint-disable-next-line no-console
      console.log('已清除前一个播放记录');
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('清除播放记录失败:', err);
    }
  };

  const reportPrivateLibraryProgress = async (
    event: 'progress' | 'stopped' | 'played' = 'progress',
    force = false,
  ) => {
    if (
      !isPrivateLibrarySource(currentSourceRef.current) ||
      !playerRef.current
    ) {
      return;
    }

    if (event === 'progress' && !force && privateProgressPausedRef.current) {
      return;
    }

    const now = Date.now();
    if (!force && now - privateProgressSyncRef.current < 30_000) {
      return;
    }

    const { connectorId, sourceItemId } = getPrivatePlaybackIdentity();
    if (!connectorId || !sourceItemId) {
      return;
    }

    const currentTime = Math.max(0, playerRef.current.currentTime || 0);
    const duration = Math.max(0, playerRef.current.duration || 0);

    const payload = {
      connectorId,
      sourceItemId,
      event,
      positionTicks: Math.floor(currentTime * 10_000_000),
      runtimeTicks: Math.floor(duration * 10_000_000),
      paused: Boolean(playerRef.current.paused),
    };

    try {
      await fetch('/api/private-library/progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: event !== 'progress',
      });
      privateProgressSyncRef.current = now;
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn('私人影库进度同步失败:', error);
    }
  };

  const maybeSaveProgressOnTimeUpdate = (now: number) => {
    // 定时保存播放进度
    let interval = 5000;
    if (process.env.NEXT_PUBLIC_STORAGE_TYPE === 'upstash') {
      interval = 20000;
    }
    if (now - lastSaveTimeRef.current > interval) {
      saveCurrentPlayProgress();
      lastSaveTimeRef.current = now;
    }
    reportPrivateLibraryProgress('progress');
  };

  const lifecycleCallbacksRef = useRef({
    saveCurrentPlayProgress,
    reportPrivateLibraryProgress,
    onBeforeUnloadCleanup,
    onVisibilityHidden,
    onVisibilityVisible,
  });
  lifecycleCallbacksRef.current = {
    saveCurrentPlayProgress,
    reportPrivateLibraryProgress,
    onBeforeUnloadCleanup,
    onVisibilityHidden,
    onVisibilityVisible,
  };

  useEffect(() => {
    const handleBeforeUnload = () => {
      lifecycleCallbacksRef.current.saveCurrentPlayProgress();
      lifecycleCallbacksRef.current.reportPrivateLibraryProgress(
        'stopped',
        true,
      );
      lifecycleCallbacksRef.current.onBeforeUnloadCleanup();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        lifecycleCallbacksRef.current.saveCurrentPlayProgress();
        lifecycleCallbacksRef.current.reportPrivateLibraryProgress(
          'stopped',
          true,
        );
        lifecycleCallbacksRef.current.onVisibilityHidden();
      } else if (document.visibilityState === 'visible') {
        lifecycleCallbacksRef.current.onVisibilityVisible();
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [currentEpisodeIndex, detail]);

  // 清理定时器
  useEffect(() => {
    const intervalRef = saveIntervalRef;
    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
      }
    };
  }, []);

  // 收藏按作品判断：当前源的收藏、其他源或首页大图（豆瓣 ID）收藏的同名作品都算
  const favoriteTitle = detail?.title || videoTitleRef.current;
  const favoriteYear = detail?.year;

  useEffect(() => {
    if (!currentSource || !currentId) return;
    const target = {
      source: currentSource,
      id: currentId,
      title: favoriteTitle,
      year: favoriteYear,
    };
    let active = true;

    getAllFavorites()
      .then((favorites) => {
        if (active) {
          setFavorited(findMatchingFavoriteKeys(favorites, target).length > 0);
        }
      })
      .catch((err) => {
        // eslint-disable-next-line no-console
        console.error('检查收藏状态失败:', err);
      });

    const unsubscribe = subscribeToDataUpdates(
      'favoritesUpdated',
      (favorites: Record<string, { title?: string; year?: string }>) => {
        setFavorited(findMatchingFavoriteKeys(favorites, target).length > 0);
      },
    );

    return () => {
      active = false;
      unsubscribe();
    };
  }, [currentSource, currentId, favoriteTitle, favoriteYear]);

  // 切换收藏
  const handleToggleFavorite = async () => {
    if (
      !videoTitleRef.current ||
      !detailRef.current ||
      !currentSourceRef.current ||
      !currentIdRef.current
    ) {
      return;
    }

    try {
      if (favorited) {
        // 取消收藏时把同一部作品在各个源下的收藏都删掉，否则按钮会马上又变回已收藏
        const keys = findMatchingFavoriteKeys(await getAllFavorites(), {
          source: currentSourceRef.current,
          id: currentIdRef.current,
          title: videoTitleRef.current,
          year: detailRef.current?.year,
        });
        await Promise.all(
          keys.map((key) => deleteFavorite(...splitFavoriteKey(key))),
        );
        setFavorited(false);
      } else {
        await saveFavorite(currentSourceRef.current, currentIdRef.current, {
          title: videoTitleRef.current,
          source_name: detailRef.current?.source_name || '',
          year: detailRef.current?.year,
          cover: detailRef.current?.poster || '',
          total_episodes: detailRef.current?.episodes.length || 1,
          save_time: Date.now(),
          search_title: searchTitle,
        });
        setFavorited(true);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('切换收藏失败:', err);
    }
  };

  return {
    favorited,
    saveIntervalRef,
    saveCurrentPlayProgress,
    deletePreviousPlayRecord,
    reportPrivateLibraryProgress,
    maybeSaveProgressOnTimeUpdate,
    handleToggleFavorite,
  };
}
