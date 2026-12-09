import { Radio } from 'lucide-react';
import { useRouter } from 'next/navigation';
import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  fetchFallbackCover,
  writeBackPlayRecordCover,
} from '@/lib/cover-fallback.client';
import {
  deleteFavorite,
  deletePlayRecord,
  generateStorageKey,
  isFavorited,
  saveFavorite,
  subscribeToDataUpdates,
} from '@/lib/db.client';
import { useLongPress } from '@/hooks/useLongPress';

import {
  buildVideoTargetUrl,
  CARD_ROOT_STYLE,
  getSourceSummary,
  getVideoCardConfig,
  NO_SELECT_STYLE,
  preventContextMenu,
  preventDragStart,
} from './video-card/helpers';
import type { VideoCardHandle, VideoCardProps } from './video-card/types';
import { VideoCardActionSheet } from './video-card/VideoCardActionSheet';
import { VideoCardPoster } from './video-card/VideoCardPoster';

export type { VideoCardHandle, VideoCardProps };

const VideoCard = forwardRef<VideoCardHandle, VideoCardProps>(
  function VideoCard(
    {
      id,
      title = '',
      query = '',
      poster = '',
      episodes,
      source,
      source_name,
      source_names,
      progress = 0,
      year,
      from,
      currentEpisode,
      douban_id,
      onDelete,
      rate,
      type = '',
      isBangumi = false,
      isAggregate = false,
      origin = 'vod',
    }: VideoCardProps,
    ref,
  ) {
    const router = useRouter();
    const [favorited, setFavorited] = useState(false);
    const [isLoading, setIsLoading] = useState(false);
    const [showMobileActions, setShowMobileActions] = useState(false);
    const [isMobileActionSheetMounted, setIsMobileActionSheetMounted] =
      useState(false);
    const [searchFavorited, setSearchFavorited] = useState<boolean | null>(
      null,
    );

    // 可外部修改的可控字段
    const [dynamicEpisodes, setDynamicEpisodes] = useState<number | undefined>(
      episodes,
    );
    const [dynamicSourceNames, setDynamicSourceNames] = useState<
      string[] | undefined
    >(source_names);
    const [dynamicDoubanId, setDynamicDoubanId] = useState<number | undefined>(
      douban_id,
    );

    useEffect(() => {
      setDynamicEpisodes(episodes);
    }, [episodes]);

    useEffect(() => {
      setDynamicSourceNames(source_names);
    }, [source_names]);

    useEffect(() => {
      setDynamicDoubanId(douban_id);
    }, [douban_id]);

    useImperativeHandle(ref, () => ({
      setEpisodes: (eps?: number) => setDynamicEpisodes(eps),
      setSourceNames: (names?: string[]) => setDynamicSourceNames(names),
      setDoubanId: (nextId?: number) => setDynamicDoubanId(nextId),
    }));

    // 原封面全部加载失败（或为空）后，按片名和年份找到的替代封面
    const [fallbackPoster, setFallbackPoster] = useState('');
    const fallbackTriedRef = useRef(false);
    const displayPoster = fallbackPoster || poster;
    const actualSearchType = isAggregate
      ? dynamicEpisodes && dynamicEpisodes === 1
        ? 'movie'
        : 'tv'
      : type;

    const posterFetchPriority = useMemo<'auto' | 'low'>(
      () => (from === 'douban' || from === 'search' ? 'auto' : 'low'),
      [from],
    );

    useEffect(() => {
      setIsLoading(false);
    }, [displayPoster]);

    useEffect(() => {
      setFallbackPoster('');
      fallbackTriedRef.current = false;
    }, [poster, title, year]);

    const handleImageDone = useCallback(() => {
      setIsLoading(true);
    }, []);

    const handleCoverFallback = useCallback(() => {
      if (
        fallbackTriedRef.current ||
        fallbackPoster ||
        !title ||
        origin === 'live'
      )
        return;
      fallbackTriedRef.current = true;
      void fetchFallbackCover(title, year).then((cover) => {
        if (!cover || cover === poster) return;
        setFallbackPoster(cover);
        // 只有「继续观看」的卡片写回，且只在原封面失败或为空时写
        if (from === 'playrecord' && source && id) {
          writeBackPlayRecordCover(source, id, poster, cover).catch(
            () => undefined,
          );
        }
      });
    }, [title, year, poster, fallbackPoster, from, source, id, origin]);

    // 获取收藏状态（搜索结果页面不检查）
    useEffect(() => {
      if (from === 'douban' || from === 'search' || !source || !id) return;

      const fetchFavoriteStatus = async () => {
        try {
          const fav = await isFavorited(source, id);
          setFavorited(fav);
        } catch {
          throw new Error('检查收藏状态失败');
        }
      };

      fetchFavoriteStatus();

      const storageKey = generateStorageKey(source, id);
      const unsubscribe = subscribeToDataUpdates<Record<string, unknown>>(
        'favoritesUpdated',
        (newFavorites) => {
          setFavorited(!!newFavorites[storageKey]);
        },
      );

      return unsubscribe;
    }, [from, source, id]);

    const handleToggleFavorite = useCallback(
      async (e?: React.MouseEvent) => {
        e?.preventDefault();
        e?.stopPropagation();
        if (from === 'douban' || !source || !id) return;

        try {
          const currentFavorited =
            from === 'search' ? searchFavorited : favorited;

          if (currentFavorited) {
            await deleteFavorite(source, id);
            if (from === 'search') {
              setSearchFavorited(false);
            } else {
              setFavorited(false);
            }
          } else {
            await saveFavorite(source, id, {
              title,
              source_name: source_name || '',
              year: year || '',
              cover: poster,
              total_episodes: dynamicEpisodes ?? 1,
              save_time: Date.now(),
            });
            if (from === 'search') {
              setSearchFavorited(true);
            } else {
              setFavorited(true);
            }
          }
        } catch {
          throw new Error('切换收藏状态失败');
        }
      },
      [
        from,
        source,
        id,
        title,
        source_name,
        year,
        poster,
        dynamicEpisodes,
        favorited,
        searchFavorited,
      ],
    );

    const handleDeleteRecord = useCallback(
      async (e?: React.MouseEvent) => {
        e?.preventDefault();
        e?.stopPropagation();
        if (from !== 'playrecord' || !source || !id) return;
        try {
          await deletePlayRecord(source, id);
          onDelete?.();
        } catch {
          throw new Error('删除播放记录失败');
        }
      },
      [from, source, id, onDelete],
    );

    const targetUrl = useMemo(
      () =>
        buildVideoTargetUrl({
          origin,
          from,
          source,
          id,
          title,
          year,
          isAggregate,
          query,
          searchType: actualSearchType,
        }),
      [
        origin,
        from,
        source,
        id,
        title,
        year,
        isAggregate,
        query,
        actualSearchType,
      ],
    );

    const handleClick = useCallback(() => {
      if (targetUrl) {
        router.push(targetUrl);
      }
    }, [router, targetUrl]);

    const handlePlayInNewTab = useCallback(() => {
      if (targetUrl) {
        window.open(targetUrl, '_blank');
      }
    }, [targetUrl]);

    const checkSearchFavoriteStatus = useCallback(async () => {
      if (
        from === 'search' &&
        !isAggregate &&
        source &&
        id &&
        searchFavorited === null
      ) {
        try {
          const fav = await isFavorited(source, id);
          setSearchFavorited(fav);
        } catch {
          setSearchFavorited(false);
        }
      }
    }, [from, isAggregate, source, id, searchFavorited]);

    const openActionSheet = useCallback(() => {
      setIsMobileActionSheetMounted(true);
      setShowMobileActions(true);
      if (
        from === 'search' &&
        !isAggregate &&
        source &&
        id &&
        searchFavorited === null
      ) {
        checkSearchFavoriteStatus();
      }
    }, [
      from,
      isAggregate,
      source,
      id,
      searchFavorited,
      checkSearchFavoriteStatus,
    ]);

    const handleLongPress = useCallback(() => {
      if (!showMobileActions) {
        openActionSheet();
      }
    }, [showMobileActions, openActionSheet]);

    const handleContextMenu = useCallback(
      (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        openActionSheet();
        return false;
      },
      [openActionSheet],
    );

    const longPressProps = useLongPress({
      onLongPress: handleLongPress,
      onClick: handleClick,
      longPressDelay: 500,
    });

    const config = useMemo(() => getVideoCardConfig(from, rate), [from, rate]);

    const sourceSummary = useMemo(
      () => getSourceSummary(dynamicSourceNames, isAggregate),
      [dynamicSourceNames, isAggregate],
    );

    const handleCloseActions = useCallback(() => {
      setShowMobileActions(false);
    }, []);

    const handleAfterCloseActions = useCallback(() => {
      setIsMobileActionSheetMounted(false);
    }, []);

    return (
      <>
        <div
          className='video-card-root group relative w-full rounded-lg bg-transparent cursor-pointer transition-all duration-150 ease-out hover:shadow-sm hover:shadow-black/20 hover:z-500 active:scale-95 active:opacity-80'
          onClick={handleClick}
          {...longPressProps}
          style={CARD_ROOT_STYLE}
          onContextMenu={handleContextMenu}
          onDragStart={preventDragStart}
        >
          <VideoCardPoster
            displayPoster={displayPoster}
            title={title}
            from={from}
            origin={origin}
            isLoaded={isLoading}
            posterFetchPriority={posterFetchPriority}
            config={config}
            favorited={favorited}
            year={year}
            rate={rate}
            episodes={dynamicEpisodes}
            currentEpisode={currentEpisode}
            doubanId={dynamicDoubanId}
            isBangumi={isBangumi}
            sourceSummary={sourceSummary}
            onFallback={handleCoverFallback}
            onImageDone={handleImageDone}
            onDeleteRecord={handleDeleteRecord}
            onToggleFavorite={handleToggleFavorite}
          />

          {/* 进度条 */}
          {config.showProgress && progress !== undefined && (
            <div
              className='mt-1 h-1 w-full bg-gray-200 rounded-full overflow-hidden'
              style={NO_SELECT_STYLE}
              onContextMenu={preventContextMenu}
            >
              <div
                className='h-full bg-green-500 transition-all duration-500 ease-out'
                style={{ width: `${progress}%`, ...NO_SELECT_STYLE }}
                onContextMenu={preventContextMenu}
              />
            </div>
          )}

          {/* 标题与来源 */}
          <div
            className='mt-2 text-center'
            style={NO_SELECT_STYLE}
            onContextMenu={preventContextMenu}
          >
            <div className='relative' style={NO_SELECT_STYLE}>
              <span
                className='block text-sm font-semibold truncate text-slate-800 dark:text-gray-100 transition-colors duration-300 ease-in-out group-hover:text-green-600 dark:group-hover:text-green-400 peer'
                title={title}
                style={NO_SELECT_STYLE}
                onContextMenu={preventContextMenu}
              >
                {title}
              </span>
            </div>
            {config.showSourceName && source_name && (
              <span
                className='block text-xs text-slate-600 dark:text-gray-400 mt-1'
                style={NO_SELECT_STYLE}
                onContextMenu={preventContextMenu}
              >
                <span
                  className='inline-block border rounded px-2 py-0.5 border-gray-500/60 dark:border-gray-400/60 transition-all duration-300 ease-in-out group-hover:border-green-500/60 group-hover:text-green-600 dark:group-hover:text-green-400'
                  style={NO_SELECT_STYLE}
                  onContextMenu={preventContextMenu}
                >
                  {origin === 'live' && (
                    <Radio
                      size={12}
                      className='inline-block text-gray-500 dark:text-gray-400 mr-1.5'
                    />
                  )}
                  {source_name}
                </span>
              </span>
            )}
          </div>
        </div>

        {/* 操作菜单 - 支持右键和长按触发 */}
        {isMobileActionSheetMounted && (
          <VideoCardActionSheet
            isOpen={showMobileActions}
            onClose={handleCloseActions}
            onAfterClose={handleAfterCloseActions}
            config={config}
            from={from}
            origin={origin}
            title={title}
            poster={displayPoster}
            source={source}
            id={id}
            sourceName={source_name}
            sourceNames={dynamicSourceNames}
            isAggregate={isAggregate}
            isBangumi={isBangumi}
            doubanId={dynamicDoubanId}
            currentEpisode={currentEpisode}
            totalEpisodes={dynamicEpisodes}
            favorited={favorited}
            searchFavorited={searchFavorited}
            onPlay={handleClick}
            onPlayInNewTab={handlePlayInNewTab}
            onToggleFavorite={handleToggleFavorite}
            onDeleteRecord={handleDeleteRecord}
          />
        )}
      </>
    );
  },
);

export default memo(VideoCard);
