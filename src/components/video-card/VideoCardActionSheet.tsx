import {
  ExternalLink,
  Heart,
  Link,
  PlayCircleIcon,
  Trash2,
} from 'lucide-react';
import dynamic from 'next/dynamic';
import React, { useMemo } from 'react';

import { getExternalDetailUrl } from './helpers';
import type { VideoCardConfig, VideoCardProps } from './types';

const MobileActionSheet = dynamic(
  () => import('@/components/MobileActionSheet'),
  { ssr: false },
);

interface ActionItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  onClick: (e?: React.MouseEvent) => void | Promise<void>;
  color?: 'default' | 'danger' | 'primary';
  disabled?: boolean;
}

interface VideoCardActionSheetProps {
  isOpen: boolean;
  onClose: () => void;
  onAfterClose: () => void;
  config: VideoCardConfig;
  from: VideoCardProps['from'];
  origin: 'vod' | 'live';
  title: string;
  poster: string;
  source?: string;
  id?: string;
  sourceName?: string;
  sourceNames?: string[];
  isAggregate: boolean;
  isBangumi: boolean;
  doubanId?: number;
  currentEpisode?: number;
  totalEpisodes?: number;
  favorited: boolean;
  searchFavorited: boolean | null;
  onPlay: () => void;
  onPlayInNewTab: () => void;
  onToggleFavorite: (e?: React.MouseEvent) => void;
  onDeleteRecord: (e?: React.MouseEvent) => void;
}

export const VideoCardActionSheet: React.FC<VideoCardActionSheetProps> = ({
  isOpen,
  onClose,
  onAfterClose,
  config,
  from,
  origin,
  title,
  poster,
  source,
  id,
  sourceName,
  sourceNames,
  isAggregate,
  isBangumi,
  doubanId,
  currentEpisode,
  totalEpisodes,
  favorited,
  searchFavorited,
  onPlay,
  onPlayInNewTab,
  onToggleFavorite,
  onDeleteRecord,
}) => {
  const actions = useMemo<ActionItem[]>(() => {
    const list: ActionItem[] = [];

    if (config.showPlayButton) {
      list.push({
        id: 'play',
        label: origin === 'live' ? '观看直播' : '播放',
        icon: <PlayCircleIcon size={20} />,
        onClick: onPlay,
        color: 'primary',
      });

      list.push({
        id: 'play-new-tab',
        label: origin === 'live' ? '新标签页观看' : '新标签页播放',
        icon: <ExternalLink size={20} />,
        onClick: onPlayInNewTab,
        color: 'default',
      });
    }

    if (config.showHeart && from !== 'douban' && source && id) {
      const currentFavorited = from === 'search' ? searchFavorited : favorited;

      if (from === 'search' && searchFavorited === null) {
        list.push({
          id: 'favorite-loading',
          label: '收藏加载中...',
          icon: <Heart size={20} />,
          onClick: () => undefined,
          disabled: true,
        });
      } else {
        list.push({
          id: 'favorite',
          label: currentFavorited ? '取消收藏' : '添加收藏',
          icon: currentFavorited ? (
            <Heart size={20} className='fill-red-600 stroke-red-600' />
          ) : (
            <Heart size={20} className='fill-transparent stroke-red-500' />
          ),
          onClick: () => onToggleFavorite(),
          color: currentFavorited ? 'danger' : 'default',
        });
      }
    }

    if (config.showCheckCircle && from === 'playrecord' && source && id) {
      list.push({
        id: 'delete',
        label: '删除记录',
        icon: <Trash2 size={20} />,
        onClick: () => onDeleteRecord(),
        color: 'danger',
      });
    }

    if (config.showDoubanLink && doubanId && doubanId !== 0) {
      list.push({
        id: 'douban',
        label: isBangumi ? 'Bangumi 详情' : '豆瓣详情',
        icon: <Link size={20} />,
        onClick: () => {
          window.open(
            getExternalDetailUrl(doubanId, isBangumi),
            '_blank',
            'noopener,noreferrer',
          );
        },
        color: 'default',
      });
    }

    return list;
  }, [
    config,
    from,
    origin,
    source,
    id,
    favorited,
    searchFavorited,
    doubanId,
    isBangumi,
    onPlay,
    onPlayInNewTab,
    onToggleFavorite,
    onDeleteRecord,
  ]);

  const uniqueSources = useMemo(
    () =>
      isAggregate && sourceNames ? Array.from(new Set(sourceNames)) : undefined,
    [isAggregate, sourceNames],
  );

  return (
    <MobileActionSheet
      isOpen={isOpen}
      onClose={onClose}
      onAfterClose={onAfterClose}
      title={title}
      poster={poster}
      actions={actions}
      sources={uniqueSources}
      isAggregate={isAggregate}
      sourceName={sourceName}
      currentEpisode={currentEpisode}
      totalEpisodes={totalEpisodes}
      origin={origin}
    />
  );
};
