import { Heart, Link, PlayCircleIcon, Trash2 } from 'lucide-react';
import React from 'react';

import ExternalImage from '@/components/ExternalImage';
import { ImagePlaceholder } from '@/components/ImagePlaceholder';
import { SimpleRatingBadge } from '@/components/RatingBadge';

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
  return (
    <div
      className={`relative aspect-2/3 overflow-hidden rounded-lg ${origin === 'live' ? 'ring-1 ring-gray-300/80 dark:ring-gray-600/80' : ''}`}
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

      {/* 悬浮遮罩 */}
      <div
        className='absolute inset-0 bg-linear-to-t from-black/80 via-black/20 to-transparent transition-opacity duration-300 ease-in-out opacity-0 group-hover:opacity-100'
        style={NO_SELECT_STYLE}
        onContextMenu={preventContextMenu}
      />

      {/* 播放按钮 */}
      {config.showPlayButton && (
        <div
          data-button='true'
          className='absolute inset-0 flex items-center justify-center opacity-0 transition-all duration-300 ease-in-out delay-75 group-hover:opacity-100 group-hover:scale-100'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          <PlayCircleIcon
            size={50}
            strokeWidth={0.8}
            className='text-white fill-transparent transition-all duration-300 ease-out hover:fill-green-500 hover:scale-[1.1]'
            style={NO_SELECT_STYLE}
            onContextMenu={preventContextMenu}
          />
        </div>
      )}

      {/* 操作按钮 */}
      {(config.showHeart || config.showCheckCircle) && (
        <div
          data-button='true'
          className='absolute bottom-3 right-3 flex gap-3 opacity-0 translate-y-2 transition-all duration-300 ease-in-out sm:group-hover:opacity-100 sm:group-hover:translate-y-0'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          {config.showCheckCircle && (
            <Trash2
              onClick={onDeleteRecord}
              size={20}
              className='text-white transition-all duration-300 ease-out hover:stroke-red-500 hover:scale-[1.1]'
              style={NO_SELECT_STYLE}
              onContextMenu={preventContextMenu}
            />
          )}
          {config.showHeart && from !== 'search' && (
            <Heart
              onClick={onToggleFavorite}
              size={20}
              className={`transition-all duration-300 ease-out ${
                favorited
                  ? 'fill-red-600 stroke-red-600'
                  : 'fill-transparent stroke-white hover:stroke-red-400'
              } hover:scale-[1.1]`}
              style={NO_SELECT_STYLE}
              onContextMenu={preventContextMenu}
            />
          )}
        </div>
      )}

      {/* 年份徽章 */}
      {config.showYear && year && year !== 'unknown' && year.trim() !== '' && (
        <div
          className='absolute top-2 bg-black/75 text-white text-xs font-medium px-2 py-1 rounded shadow-sm transition-all duration-300 ease-out group-hover:opacity-90 left-2'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          {year}
        </div>
      )}

      {/* 评分徽章 */}
      {config.showRating && rate && <SimpleRatingBadge rating={rate} />}

      {/* 集数角标 - Netflix/LunaTV 风格 */}
      {episodes && episodes > 1 && (
        <div
          className='absolute top-2 right-2 flex items-stretch overflow-hidden rounded-md shadow-lg transition-all duration-300 ease-out group-hover:scale-105'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          {currentEpisode ? (
            <>
              <span className='flex items-center bg-red-600 px-1.5 py-0.5 text-[10px] font-bold text-white'>
                EP {String(currentEpisode).padStart(2, '0')}
              </span>
              <span className='flex items-center bg-black/80 px-1.5 py-0.5 text-[10px] font-medium text-white/60'>
                / {episodes}
              </span>
            </>
          ) : (
            <span className='flex items-center bg-black/80 px-2 py-0.5 text-[10px] font-medium text-white/80'>
              {episodes} 集
            </span>
          )}
        </div>
      )}

      {/* 豆瓣链接 */}
      {config.showDoubanLink && doubanId && doubanId !== 0 && (
        <a
          href={getExternalDetailUrl(doubanId, isBangumi)}
          target='_blank'
          rel='noopener noreferrer'
          onClick={(e) => e.stopPropagation()}
          className='absolute top-2 left-2 opacity-0 -translate-x-2 transition-all duration-300 ease-in-out delay-100 sm:group-hover:opacity-100 sm:group-hover:translate-x-0'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          <div
            className='bg-green-500 text-white text-xs font-bold w-7 h-7 rounded-full flex items-center justify-center shadow-md hover:bg-green-600 hover:scale-[1.1] transition-all duration-300 ease-out'
            style={NO_SELECT_STYLE}
            onContextMenu={preventContextMenu}
          >
            <Link size={16} style={NO_POINTER_STYLE} />
          </div>
        </a>
      )}

      {/* 聚合播放源指示器 */}
      {sourceSummary && (
        <div
          className='absolute bottom-2 right-2 opacity-0 transition-all duration-300 ease-in-out delay-75 sm:group-hover:opacity-100'
          style={NO_SELECT_STYLE}
          onContextMenu={preventContextMenu}
        >
          <div
            className='relative group/sources'
            title={sourceSummary.title}
            style={NO_SELECT_STYLE}
          >
            <div
              className='bg-gray-700 text-white text-xs font-bold w-6 h-6 sm:w-7 sm:h-7 rounded-full flex items-center justify-center shadow-md hover:bg-gray-600 hover:scale-[1.1] transition-all duration-300 ease-out cursor-pointer'
              style={NO_SELECT_STYLE}
              onContextMenu={preventContextMenu}
            >
              {sourceSummary.count}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
