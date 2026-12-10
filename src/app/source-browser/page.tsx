'use client';

import { ChevronDown, Loader2, Search } from 'lucide-react';
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import useBrowseVideos from '@/hooks/useBrowseVideos';
import { useSourceFilter } from '@/hooks/useSourceFilter';

import SourceBrowserIcon from '@/components/icons/SourceBrowserIcon';
import PageLayout from '@/components/PageLayout';
import VideoCard from '@/components/VideoCard';
import VirtualizedVideoGrid from '@/components/VirtualizedVideoGrid';

const MAX_GRID_ITEMS = 540;
const FILTER_PANEL_CLASS =
  'rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5 backdrop-blur-md';
const FILTER_BUTTON_BASE =
  'min-h-[34px] rounded-full px-3 py-1.5 text-xs sm:text-sm font-medium transition-colors';
const FILTER_BUTTON_ACTIVE =
  'bg-[var(--action)] text-[var(--action-ink)] font-semibold';
const FILTER_BUTTON_IDLE =
  'text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]';
const EMPTY_STATE_CLASS =
  'rounded-2xl border border-dashed border-[var(--border-subtle)] bg-white/[0.02] px-4 text-center text-sm text-[var(--ink-secondary)]';

function filterButtonClass(active: boolean): string {
  return `${FILTER_BUTTON_BASE} ${
    active ? FILTER_BUTTON_ACTIVE : FILTER_BUTTON_IDLE
  }`;
}

function parseDoubanId(value: unknown): number | undefined {
  if (value == null) return undefined;

  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;

  return parsed;
}

function SourceBrowserPageClient() {
  const {
    sources,
    currentSource,
    setCurrentSource,
    sourceCategories,
    isLoadingSources,
    isLoadingCategories,
    error,
  } = useSourceFilter();
  const [keyword, setKeyword] = useState('');
  const [selectedCategoryId, setSelectedCategoryId] = useState('');
  const [filtersExpanded, setFiltersExpanded] = useState(true);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);

  const normalizedKeyword = keyword.trim().toLowerCase();
  const filteredSources = useMemo(() => {
    if (!normalizedKeyword) return sources;
    return sources.filter((source) => {
      return (
        source.name.toLowerCase().includes(normalizedKeyword) ||
        source.key.toLowerCase().includes(normalizedKeyword) ||
        source.api.toLowerCase().includes(normalizedKeyword)
      );
    });
  }, [sources, normalizedKeyword]);

  const sourceCount = sources.length + 1;
  const currentSourceConfig = useMemo(() => {
    return sources.find((source) => source.key === currentSource) || null;
  }, [currentSource, sources]);
  const currentSourceName =
    currentSource === 'auto'
      ? '聚合模式'
      : currentSourceConfig?.name || currentSource;

  const selectedCategory = useMemo(() => {
    if (!selectedCategoryId) return null;
    return (
      sourceCategories.find(
        (category) => String(category.type_id) === selectedCategoryId,
      ) || null
    );
  }, [selectedCategoryId, sourceCategories]);

  const shouldBrowseCategory =
    currentSource !== 'auto' &&
    Boolean(currentSourceConfig?.api) &&
    selectedCategory !== null;

  const {
    videos: categoryItems,
    hasMore: hasMoreCategoryItems,
    isLoading: isLoadingCategoryItems,
    isLoadingMore: isLoadingMoreCategoryItems,
    error: categoryError,
    loadMore: loadMoreCategoryItems,
  } = useBrowseVideos({
    sourceKey: currentSource,
    sourceApi: currentSourceConfig?.api ?? null,
    categoryId: selectedCategoryId,
    enabled: shouldBrowseCategory,
  });

  const hasReachedDomLimit = categoryItems.length >= MAX_GRID_ITEMS;
  const activeHasMore = hasMoreCategoryItems && !hasReachedDomLimit;
  const activeIsLoadingMore =
    isLoadingCategoryItems || isLoadingMoreCategoryItems;

  const handleLoadMore = useCallback(() => {
    if (!activeHasMore || activeIsLoadingMore || categoryItems.length === 0) {
      return;
    }
    loadMoreCategoryItems();
  }, [
    activeHasMore,
    activeIsLoadingMore,
    categoryItems.length,
    loadMoreCategoryItems,
  ]);

  useEffect(() => {
    if (currentSource === 'auto') {
      setSelectedCategoryId('');
    }
  }, [currentSource]);

  useEffect(() => {
    if (currentSource === 'auto' || sourceCategories.length === 0) {
      setSelectedCategoryId('');
      return;
    }

    const stillExists = sourceCategories.some(
      (category) => String(category.type_id) === selectedCategoryId,
    );
    if (!stillExists) {
      setSelectedCategoryId(String(sourceCategories[0].type_id));
    }
  }, [currentSource, selectedCategoryId, sourceCategories]);

  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    if (!sentinel) return;
    if (!activeHasMore || activeIsLoadingMore || categoryItems.length === 0)
      return;

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          handleLoadMore();
        });
      },
      {
        root: null,
        rootMargin: '520px 0px',
        threshold: 0,
      },
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [
    activeHasMore,
    activeIsLoadingMore,
    categoryItems.length,
    handleLoadMore,
  ]);

  return (
    <PageLayout activePath='/source-browser'>
      <div className='mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8 pt-4 sm:pt-6 pb-12'>
        <div className='space-y-6'>
          {/* 轻玻璃筛选栏（三页统一） */}
          <section className={FILTER_PANEL_CLASS}>
            <div className='flex flex-wrap items-center justify-between gap-3'>
              <div className='flex items-center gap-3'>
                <div className='inline-flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-white/[0.05] text-[var(--ink-primary)]'>
                  <SourceBrowserIcon className='h-5 w-5' />
                </div>
                <div>
                  <div className='flex items-center gap-2'>
                    <h1 className='text-xl sm:text-2xl font-semibold tracking-tight text-[var(--ink-primary)]'>
                      源浏览器
                    </h1>
                    <span className='tabular-nums rounded-full border border-[var(--border-subtle)] bg-white/[0.04] px-2.5 py-0.5 text-xs text-[var(--ink-secondary)]'>
                      {sourceCount} 个源
                    </span>
                  </div>
                  <p className='mt-0.5 text-xs sm:text-sm text-[var(--ink-secondary)]'>
                    当前：{currentSourceName}
                    {currentSource !== 'auto' && selectedCategory
                      ? ` · ${selectedCategory.type_name}`
                      : ''}
                  </p>
                </div>
              </div>

              <button
                type='button'
                onClick={() => setFiltersExpanded((prev) => !prev)}
                aria-expanded={filtersExpanded}
                className='inline-flex min-h-[34px] items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]'
              >
                <span>{filtersExpanded ? '收起筛选' : '展开筛选'}</span>
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform duration-200 ${
                    filtersExpanded ? 'rotate-180' : ''
                  }`}
                  aria-hidden='true'
                />
              </button>
            </div>

            {filtersExpanded && (
              <div className='mt-4 space-y-4 border-t border-[var(--border-subtle)] pt-4'>
                {/* 搜索资源站 */}
                <div className='relative max-w-sm'>
                  <Search
                    className='pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]'
                    aria-hidden='true'
                  />
                  <input
                    value={keyword}
                    onChange={(event) => setKeyword(event.target.value)}
                    placeholder='按源名称 / 标识筛选...'
                    aria-label='按源名称或标识筛选'
                    className='h-9 w-full rounded-full border border-[var(--border-subtle)] bg-white/[0.04] pl-9 pr-3 text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors hover:border-[var(--border-strong)] focus:border-[var(--border-strong)]'
                  />
                </div>

                {/* 资源站选择 */}
                <div className='space-y-2'>
                  <div className='flex items-center justify-between'>
                    <h2 className='text-xs sm:text-sm font-medium text-[var(--ink-secondary)]'>
                      选择资源站
                    </h2>
                    {isLoadingSources ? (
                      <span className='text-xs text-[var(--ink-muted)]'>
                        加载中...
                      </span>
                    ) : null}
                  </div>
                  <div className='flex flex-wrap gap-1.5 sm:gap-2'>
                    <button
                      type='button'
                      onClick={() => setCurrentSource('auto')}
                      className={filterButtonClass(currentSource === 'auto')}
                    >
                      聚合
                    </button>

                    {filteredSources.map((source) => {
                      const active = currentSource === source.key;
                      return (
                        <button
                          key={source.key}
                          type='button'
                          onClick={() => setCurrentSource(source.key)}
                          className={filterButtonClass(active)}
                        >
                          {source.name}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 当前源分类 */}
                {currentSource !== 'auto' && (
                  <div className='space-y-2 border-t border-[var(--border-subtle)] pt-4'>
                    <h3 className='text-xs sm:text-sm font-medium text-[var(--ink-secondary)]'>
                      分类
                    </h3>
                    <div className='flex flex-wrap gap-1.5 sm:gap-2'>
                      {isLoadingCategories ? (
                        <div className='inline-flex items-center gap-1.5 text-sm text-[var(--ink-secondary)]'>
                          <Loader2 className='h-4 w-4 animate-spin' />
                          正在读取分类...
                        </div>
                      ) : sourceCategories.length === 0 ? (
                        <div className='rounded-xl border border-amber-400/25 bg-amber-400/10 px-3 py-2 text-sm text-amber-200'>
                          当前源未返回分类数据，请检查源接口。
                        </div>
                      ) : (
                        sourceCategories.map((category) => {
                          const categoryId = String(category.type_id);
                          const active = selectedCategoryId === categoryId;
                          return (
                            <button
                              key={categoryId}
                              type='button'
                              onClick={() => setSelectedCategoryId(categoryId)}
                              className={filterButtonClass(active)}
                            >
                              {category.type_name}
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* 错误提示 */}
          {error ? (
            <div
              role='alert'
              className='rounded-xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-sm text-rose-200'
            >
              {error}
            </div>
          ) : null}

          {categoryError ? (
            <div
              role='alert'
              className='rounded-xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-sm text-rose-200'
            >
              {categoryError}
            </div>
          ) : null}

          {/* 内容网格 */}
          {currentSource === 'auto' ? (
            <div className={`py-12 ${EMPTY_STATE_CLASS}`}>
              请选择一个具体数据源后再浏览分类内容。
            </div>
          ) : isLoadingCategoryItems ? (
            <div className='flex items-center justify-center gap-2 py-12 text-sm text-[var(--ink-secondary)]'>
              <span
                className='inline-block h-4 w-4 animate-spin rounded-full border-2 border-white/15 border-t-[var(--accent)]'
                aria-hidden='true'
              />
              正在拉取分类内容...
            </div>
          ) : categoryItems.length === 0 ? (
            <div className={`py-12 ${EMPTY_STATE_CLASS}`}>
              该分类暂时没有可展示内容。
            </div>
          ) : (
            <div>
              <VirtualizedVideoGrid
                data={categoryItems}
                mode='auto'
                virtualizationThreshold={36}
                overscan={620}
                className='grid grid-cols-3 gap-x-3 gap-y-6 sm:grid-cols-4 sm:gap-x-5 sm:gap-y-8 md:grid-cols-5 lg:grid-cols-6'
                itemClassName='w-full'
                itemKey={(item, index) =>
                  String(
                    item.vod_id ||
                      `${item.vod_name || 'item'}-${item.vod_year || ''}-${item.vod_pic || ''}-${index}`,
                  )
                }
                renderItem={(item) => (
                  <VideoCard
                    id={String(item.vod_id || '')}
                    source={currentSource}
                    source_name={currentSourceName}
                    title={item.vod_name || 'Untitled'}
                    poster={item.vod_pic || ''}
                    year={item.vod_year || ''}
                    douban_id={parseDoubanId(
                      item.vod_douban_id ?? item.douban_id,
                    )}
                    from='search'
                  />
                )}
              />

              <div className='mt-10 flex flex-col items-center gap-4 pb-2'>
                <div
                  ref={loadMoreSentinelRef}
                  className='h-1 w-full'
                  aria-hidden='true'
                />
                <button
                  type='button'
                  onClick={handleLoadMore}
                  disabled={!activeHasMore || activeIsLoadingMore}
                  className='inline-flex min-w-40 items-center justify-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2.5 text-sm font-medium text-[var(--ink-primary)] backdrop-blur-md transition-colors hover:border-[var(--border-strong)] hover:bg-white/[0.08] disabled:cursor-not-allowed disabled:opacity-45'
                >
                  {activeIsLoadingMore ? (
                    <>
                      <span
                        className='inline-block h-4 w-4 animate-spin rounded-full border-2 border-white/15 border-t-[var(--accent)]'
                        aria-hidden='true'
                      />
                      加载中...
                    </>
                  ) : activeHasMore ? (
                    '加载更多'
                  ) : hasReachedDomLimit ? (
                    '已达性能上限'
                  ) : (
                    '已到底部'
                  )}
                </button>
                {hasReachedDomLimit ? (
                  <p className='tabular-nums text-xs text-[var(--ink-muted)]'>
                    已限制最大渲染数量（{MAX_GRID_ITEMS}），请切换分类继续浏览。
                  </p>
                ) : null}
              </div>
            </div>
          )}
        </div>
      </div>
    </PageLayout>
  );
}

export default function SourceBrowserPage() {
  return (
    <Suspense>
      <SourceBrowserPageClient />
    </Suspense>
  );
}
