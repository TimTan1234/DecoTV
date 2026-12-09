'use client';

import { ExternalLink, MessageCircle, Star, User } from 'lucide-react';
import { memo, useState } from 'react';

import type { DoubanComment } from '@/hooks/useDoubanInfo';

import ExternalImage from '@/components/ExternalImage';

// ============================================================================
// Types
// ============================================================================

interface MovieReviewsProps {
  /** 评论列表 */
  comments: DoubanComment[];
  /** 是否正在加载 */
  loading?: boolean;
  /** 评论总数 */
  total?: number;
  /** 豆瓣 ID，用于生成"查看更多"链接 */
  doubanId?: string | number;
  /** 最多显示数量 */
  maxDisplay?: number;
}

// ============================================================================
// Sub Components
// ============================================================================

/**
 * 评分星星显示
 */
const RatingStars = memo(function RatingStars({
  value,
  max = 5,
}: {
  value: number;
  max?: number;
}) {
  return (
    <div className='flex items-center gap-0.5'>
      {Array.from({ length: max }).map((_, i) => (
        <Star
          key={i}
          className={`h-3 w-3 ${
            i < value ? 'fill-amber-400 text-amber-400' : 'text-white/15'
          }`}
        />
      ))}
    </div>
  );
});

/**
 * 单条评论卡片
 */
const CommentCard = memo(function CommentCard({
  comment,
}: {
  comment: DoubanComment;
}) {
  const [avatarError, setAvatarError] = useState(false);

  // 计算评分 (豆瓣评分 1-5 星)
  const starRating = comment.rating?.value || 0;

  // 格式化时间
  const formatDate = (dateStr: string) => {
    try {
      const date = new Date(dateStr);
      return date.toLocaleDateString('zh-CN', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
    } catch {
      return dateStr;
    }
  };

  return (
    <div className='rounded-xl border border-[var(--border-subtle)] bg-white/[0.03] p-4 transition-colors hover:border-[var(--border-strong)]'>
      {/* 用户信息 */}
      <div className='mb-3 flex items-center gap-3'>
        {/* 头像 */}
        <div className='relative h-9 w-9 shrink-0 overflow-hidden rounded-full border border-[var(--border-subtle)] bg-white/[0.06]'>
          {comment.author.avatar && !avatarError ? (
            <ExternalImage
              src={comment.author.avatar}
              alt={comment.author.name}
              fill
              className='object-cover'
              referrerPolicy='no-referrer'
              onError={() => setAvatarError(true)}
              sizes='36px'
            />
          ) : (
            <div className='flex h-full w-full items-center justify-center'>
              <User className='h-4 w-4 text-[var(--ink-muted)]' />
            </div>
          )}
        </div>

        {/* 用户名和时间 */}
        <div className='min-w-0 flex-1'>
          <p className='truncate text-sm font-medium text-[var(--ink-primary)]'>
            {comment.author.name}
          </p>
          <div className='flex items-center gap-2'>
            {starRating > 0 && <RatingStars value={starRating} />}
            <span className='tabular-nums text-xs text-[var(--ink-muted)]'>
              {formatDate(comment.created_at)}
            </span>
          </div>
        </div>
      </div>

      {/* 评论内容 */}
      <p className='line-clamp-4 text-sm leading-relaxed text-[var(--ink-secondary)]'>
        {comment.content}
      </p>

      {/* 有用数 */}
      {comment.useful_count > 0 && (
        <div className='mt-3 tabular-nums text-xs text-[var(--ink-muted)]'>
          {comment.useful_count} 人认为有用
        </div>
      )}
    </div>
  );
});

const Skeleton = memo(function Skeleton({ count = 6 }: { count?: number }) {
  return (
    <div className='grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3'>
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={i}
          className='animate-pulse rounded-xl border border-[var(--border-subtle)] bg-white/[0.03] p-4'
        >
          <div className='mb-3 flex items-center gap-3'>
            <div className='h-9 w-9 rounded-full bg-white/10' />
            <div className='flex-1'>
              <div className='mb-1 h-4 w-20 rounded bg-white/10' />
              <div className='h-3 w-24 rounded bg-white/10' />
            </div>
          </div>
          <div className='space-y-2'>
            <div className='h-3 w-full rounded bg-white/10' />
            <div className='h-3 w-full rounded bg-white/10' />
            <div className='h-3 w-2/3 rounded bg-white/10' />
          </div>
        </div>
      ))}
    </div>
  );
});

const EmptyState = memo(function EmptyState() {
  return (
    <div className='flex flex-col items-center justify-center py-8 text-center'>
      <div className='mb-3 flex h-12 w-12 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-white/[0.04]'>
        <MessageCircle className='h-5 w-5 text-[var(--ink-muted)]' />
      </div>
      <p className='text-sm font-medium text-[var(--ink-secondary)]'>
        暂无短评
      </p>
      <p className='mt-1 text-xs text-[var(--ink-muted)]'>还没有用户发表短评</p>
    </div>
  );
});

// ============================================================================
// Main Component
// ============================================================================

/**
 * 电影短评列表组件
 * 卡片式网格布局
 */
function MovieReviewsComponent({
  comments,
  loading = false,
  total = 0,
  doubanId,
  maxDisplay = 6,
}: MovieReviewsProps) {
  if (loading) {
    return <Skeleton count={maxDisplay} />;
  }

  const displayComments = comments.slice(0, maxDisplay);
  const hasMore = total > maxDisplay;

  // 生成豆瓣链接
  const doubanUrl = doubanId
    ? `https://movie.douban.com/subject/${doubanId}/comments`
    : null;

  return (
    <div className='space-y-4'>
      <div className='flex items-center justify-between'>
        <div className='flex items-center gap-2 text-sm font-medium text-[var(--ink-primary)]'>
          <MessageCircle className='h-4 w-4 text-[var(--ink-secondary)]' />
          <span>精彩短评</span>
          {total > 0 && (
            <span className='tabular-nums text-xs font-normal text-[var(--ink-muted)]'>
              ({total})
            </span>
          )}
        </div>

        {hasMore && doubanUrl && (
          <a
            href={doubanUrl}
            target='_blank'
            rel='noopener noreferrer'
            className='inline-flex items-center gap-1 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]'
          >
            查看更多
            <ExternalLink className='h-3.5 w-3.5' />
          </a>
        )}
      </div>

      {/* 评论列表 */}
      {displayComments.length > 0 ? (
        <div className='grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4'>
          {displayComments.map((comment) => (
            <CommentCard key={comment.id} comment={comment} />
          ))}
        </div>
      ) : (
        <EmptyState />
      )}
    </div>
  );
}

export const MovieReviews = memo(MovieReviewsComponent);

export default MovieReviews;
