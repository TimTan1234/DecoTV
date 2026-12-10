import type React from 'react';

import type { SourceSummary, VideoCardConfig, VideoCardProps } from './types';

export const POSTER_BLUR_DATA_URL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

export const NO_SELECT_STYLE: React.CSSProperties = {
  WebkitUserSelect: 'none',
  userSelect: 'none',
  WebkitTouchCallout: 'none',
};

export const NO_POINTER_STYLE: React.CSSProperties = {
  ...NO_SELECT_STYLE,
  pointerEvents: 'none',
};

export const CARD_ROOT_STYLE: React.CSSProperties = {
  ...NO_SELECT_STYLE,
  WebkitTapHighlightColor: 'transparent',
  // 消除移动端 300ms 触摸延迟
  touchAction: 'manipulation',
  pointerEvents: 'auto',
  // GPU 加速：创建独立合成层
  contain: 'layout style paint',
};

const PRIORITY_SOURCES = [
  '爱奇艺',
  '腾讯视频',
  '优酷',
  '芒果TV',
  '哔哩哔哩',
  'Netflix',
  'Disney+',
];

export function preventContextMenu(e: React.MouseEvent): false {
  e.preventDefault();
  return false;
}

export function preventDragStart(e: React.DragEvent): false {
  e.preventDefault();
  return false;
}

export function getVideoCardConfig(
  from: VideoCardProps['from'],
  rate?: string,
): VideoCardConfig {
  switch (from) {
    case 'playrecord':
      return {
        showSourceName: true,
        showProgress: true,
        showPlayButton: true,
        showHeart: true,
        showCheckCircle: true,
        showDoubanLink: false,
        showRating: false,
        showYear: false,
      };
    case 'favorite':
      return {
        showSourceName: true,
        showProgress: false,
        showPlayButton: true,
        showHeart: true,
        showCheckCircle: false,
        showDoubanLink: false,
        showRating: false,
        showYear: false,
      };
    case 'douban':
      return {
        showSourceName: false,
        showProgress: false,
        showPlayButton: true,
        showHeart: false,
        showCheckCircle: false,
        showDoubanLink: true,
        showRating: !!rate,
        showYear: false,
      };
    case 'search':
    default:
      return {
        showSourceName: true,
        showProgress: false,
        showPlayButton: true,
        showHeart: true, // 移动端菜单中需要显示收藏选项
        showCheckCircle: false,
        showDoubanLink: true, // 移动端菜单中显示豆瓣链接
        showRating: false,
        showYear: true,
      };
  }
}

export function getSourceSummary(
  sourceNames?: string[],
  isAggregate?: boolean,
): SourceSummary | null {
  if (!isAggregate || !sourceNames?.length) return null;

  const uniqueSources = Array.from(new Set(sourceNames));
  const sortedSources = uniqueSources.slice().sort((a, b) => {
    const aIndex = PRIORITY_SOURCES.indexOf(a);
    const bIndex = PRIORITY_SOURCES.indexOf(b);
    if (aIndex !== -1 && bIndex !== -1) return aIndex - bIndex;
    if (aIndex !== -1) return -1;
    if (bIndex !== -1) return 1;
    return a.localeCompare(b);
  });

  return {
    count: sortedSources.length,
    title: sortedSources.join(', '),
  };
}

export interface VideoTargetUrlParams {
  origin: 'vod' | 'live';
  from: VideoCardProps['from'];
  source?: string;
  id?: string;
  title: string;
  year?: string;
  isAggregate: boolean;
  query: string;
  searchType: string;
  doubanId?: number;
  isBangumi?: boolean;
}

export function buildVideoTargetUrl({
  origin,
  from,
  source,
  id,
  title,
  year,
  isAggregate,
  query,
  searchType,
  doubanId,
  isBangumi = false,
}: VideoTargetUrlParams): string | null {
  if (origin === 'live' && source && id) {
    return `/live?source=${source.replace('live_', '')}&id=${id.replace('live_', '')}`;
  }
  const hasValidDoubanId =
    typeof doubanId === 'number' && Number.isFinite(doubanId) && doubanId > 0;
  if (hasValidDoubanId && ((from === 'douban' && !isBangumi) || isAggregate)) {
    const params = new URLSearchParams({ title: title.trim() });
    if (year) params.set('year', year);
    if (searchType) params.set('stype', searchType);
    return `/detail/${Math.floor(doubanId)}?${params.toString()}`;
  }
  if (from === 'douban' || (isAggregate && !source && !id)) {
    return `/play?title=${encodeURIComponent(title.trim())}${
      year ? `&year=${year}` : ''
    }${searchType ? `&stype=${searchType}` : ''}${
      isAggregate ? '&prefer=true' : ''
    }${query ? `&stitle=${encodeURIComponent(query.trim())}` : ''}`;
  }
  if (source && id) {
    return `/play?source=${source}&id=${id}&title=${encodeURIComponent(
      title,
    )}${year ? `&year=${year}` : ''}${isAggregate ? '&prefer=true' : ''}${
      query ? `&stitle=${encodeURIComponent(query.trim())}` : ''
    }${searchType ? `&stype=${searchType}` : ''}`;
  }
  return null;
}

export function getExternalDetailUrl(
  doubanId: number,
  isBangumi: boolean,
): string {
  return isBangumi
    ? `https://bgm.tv/subject/${doubanId.toString()}`
    : `https://movie.douban.com/subject/${doubanId.toString()}`;
}
