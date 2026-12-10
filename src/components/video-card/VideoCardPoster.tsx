import { Heart, Link, Play, Star, Trash2 } from 'lucide-react';
import React from 'react';

import ExternalImage from '@/components/ExternalImage';
import { ImagePlaceholder } from '@/components/ImagePlaceholder';

import {
  getExternalDetailUrl,
  NO_POINTER_STYLE,
  NO_SELECT_STYLE,
  POSTER_BLUR_DATA_URL,
  preventContextMenu,
  preventDragStart,
} from './helpers';
import type { SourceSummary, VideoCardConfig, VideoCardProps } from './types';

interface VideoCardPosterProps {
  displayPoster: string;
  title: string;
  from: VideoCardProps['from'];
  origin: 'vod' | 'live';
  isLoaded: boolean;
  posterFetchPriority: 'auto' | 'low';
  config: VideoCardConfig;
  favorited: boolean;
  year?: string;
  rate?: string;
  episodes?: number;
  currentEpisode?: number;
  doubanId?: number;
  isBangumi: boolean;
  sourceSummary: SourceSummary | null;
  onFallback: () => void;
  onImageDone: () => void;
  onDeleteRecord: (e: React.MouseEvent) => void;
  onToggleFavorite: (e: React.MouseEvent) => void;
}

export const VideoCardPoster: React.FC<VideoCardPosterProps> = ({
  displayPoster,
  title,
  from,
  origin,
  isLoaded,
  posterFetchPriority,
  config,
  favorited,
  year,
  rate,
  episodes,
  currentEpisode,
  doubanId,
  isBangumi,
  sourceSummary,
  onFallback,
  onImageDone,
  onDeleteRecord,
  onToggleFavorite,
}) => {
  const cleanYear = year && year !== 'unknown' ? year.trim() : '';
  const hasEpisodes = Boolean(episodes && episodes > 1);
  const bottomLeftLabel = hasEpisodes
    ? currentEpisode
      ? `第 ${currentEpisode}/${episodes} 集`
      : `${episodes} 集`
    : cleanYear;

  return (
    <div
      className='relative aspect-2/3 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:scale-[1.03] group-hover:border-[var(--border-strong)] group-hover:shadow-[0_14px_34px_-10px_rgba(0,0,0,0.75)] group-active:duration-100 group-active:scale-[0.97] motion-reduce:group-hover:scale-100 motion-reduce:group-active:scale-100'
      style={NO_SELECT_STYLE}
      onContextMenu={preventContextMenu}
    >
      {/* 骨架屏 */}
      {!isLoaded && <ImagePlaceholder aspectRatio='aspect-2/3' />}

      {/* 海报图片 */}
      <ExternalImage
        src={displayPoster}
        onFallback={onFallback}
        alt={title}
        fill
        className={`${
          origin === 'live' ? 'object-contain' : 'object-cover'
        } transition-opacity duration-300 ${
          isLoaded ? 'opacity-100' : 'opacity-0'
        }`}
        referrerPolicy='no-referrer'
        loading='lazy'
        fetchPriority={posterFetchPriority}
        decoding='async'
        sizes='(max-width: 640px) 31vw, (max-width: 1024px) 18vw, 12vw'
        placeholder={from === 'douban' ? 'empty' : 'blur'}
        blurDataURL={POSTER_BLUR_DATA_URL}
        onLoad={onImageDone}
        onError={onImageDone}
        style={NO_POINTER_STYLE}
        onContextMenu={preventContextMenu}
        onDragStart={preventDragStart}
      />

      {/* 悬浮暗部遮罩 */}
      <div
        className='absolute inset-0 bg-gradient-to-t from-black/75 via-black/15 to-transparent opacity-0 transition-opacity duration-300 ease-out group-hover:opacity-100'
        style={NO_SELECT_STYLE}
        onContextMenu={preventContextMenu}
      />

      {/* 居中播放图标 */}
      {config.showPlayButton && (
        <div
          data-button='true'
          className='absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-200 ease-out group-hover:opacity-100'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          <span className='flex h-11 w-11 items-center justify-center rounded-full bg-[var(--action)] text-[var(--action-ink)] shadow-lg transition-transform duration-200 hover:scale-105'>
            <Play
              size={18}
              className='fill-current ml-0.5'
              style={NO_POINTER_STYLE}
            />
          </span>
        </div>
      )}

      {/* 右上角：评分角标 */}
      {config.showRating && rate && (
        <div
          className='absolute top-2 right-2 inline-flex items-center gap-1 rounded-full border border-white/15 bg-black/75 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-[var(--ink-primary)]'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          <Star
            size={10}
            className='fill-amber-400 text-amber-400'
            style={NO_POINTER_STYLE}
          />
          <span>{rate}</span>
        </div>
      )}

      {/* 左下角：集数或年份角标 */}
      {bottomLeftLabel && (
        <div
          className='absolute bottom-2 left-2 rounded-full border border-white/15 bg-black/75 px-2 py-0.5 text-[10px] font-medium tabular-nums text-[var(--ink-primary)]'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          {bottomLeftLabel}
        </div>
      )}

      {/* 右下角：收藏 / 删除操作按钮（桌面悬停或聚焦可见） */}
      {(config.showHeart || config.showCheckCircle) && (
        <div
          data-button='true'
          className='absolute bottom-2 right-2 flex gap-1.5 opacity-0 translate-y-1 transition-all duration-200 ease-out sm:group-hover:opacity-100 sm:group-hover:translate-y-0 focus-within:opacity-100 focus-within:translate-y-0'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          {config.showCheckCircle && (
            <button
              type='button'
              onClick={onDeleteRecord}
              aria-label='删除记录'
              className='flex h-7 w-7 items-center justify-center rounded-full border border-white/15 bg-black/75 text-white/90 transition-colors hover:bg-black/90 hover:text-red-400 focus-visible:opacity-100'
              style={NO_SELECT_STYLE}
              onContextMenu={preventContextMenu}
            >
              <Trash2 size={14} style={NO_POINTER_STYLE} />
            </button>
          )}
          {config.showHeart && from !== 'search' && (
            <button
              type='button'
              onClick={onToggleFavorite}
              aria-label={favorited ? '取消收藏' : '加入收藏'}
              className='flex h-7 w-7 items-center justify-center rounded-full border border-white/15 bg-black/75 text-white/90 transition-colors hover:bg-black/90 focus-visible:opacity-100'
              style={NO_SELECT_STYLE}
              onContextMenu={preventContextMenu}
            >
              <Heart
                size={14}
                className={
                  favorited
                    ? 'fill-red-500 stroke-red-500'
                    : 'fill-transparent stroke-white'
                }
                style={NO_POINTER_STYLE}
              />
            </button>
          )}
        </div>
      )}

      {/* 豆瓣/番组外链 */}
      {config.showDoubanLink && doubanId && doubanId !== 0 && (
        <a
          href={getExternalDetailUrl(doubanId, isBangumi)}
          target='_blank'
          rel='noopener noreferrer'
          onClick={(e) => e.stopPropagation()}
          aria-label='查看详情页'
          className='absolute top-2 left-2 opacity-0 transition-opacity duration-200 ease-out sm:group-hover:opacity-100 focus-visible:opacity-100'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          <span
            className='flex h-7 w-7 items-center justify-center rounded-full border border-white/15 bg-black/75 text-[var(--ink-primary)] transition-colors hover:bg-black/90'
            style={NO_SELECT_STYLE}
            onContextMenu={preventContextMenu}
          >
            <Link size={13} style={NO_POINTER_STYLE} />
          </span>
        </a>
      )}

      {/* 聚合播放源数量指示器 */}
      {sourceSummary && (
        <div
          className='absolute bottom-2 right-2 opacity-0 transition-opacity duration-200 ease-out sm:group-hover:opacity-100'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          <div
            title={sourceSummary.title}
            className='flex h-6 min-w-6 items-center justify-center rounded-full border border-white/15 bg-black/75 px-1.5 text-[11px] font-semibold tabular-nums text-[var(--ink-primary)]'
            style={NO_SELECT_STYLE}
          >
            {sourceSummary.count}
          </div>
        </div>
      )}
    </div>
  );
};
