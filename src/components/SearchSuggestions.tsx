'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';

import ExternalImage from './ExternalImage';

interface SearchSuggestion {
  id: string;
  title: string;
  year: string;
  poster: string;
  episodes: number;
}

interface SearchSuggestionsProps {
  query: string;
  isVisible: boolean;
  onSelect: (title: string) => void;
  onClose: () => void;
  /** 没有高亮任何建议时按 Enter：按输入框原文搜索 */
  onEnterKey: () => void;
  className?: string;
}

const DEBOUNCE_MS = 200;

function HighlightedTitle({ title, query }: { title: string; query: string }) {
  const needle = query.trim().toLowerCase();
  const index = needle ? title.toLowerCase().indexOf(needle) : -1;
  if (index === -1) return <>{title}</>;
  return (
    <>
      {title.slice(0, index)}
      <span className='font-semibold text-[var(--ink-primary)]'>
        {title.slice(index, index + needle.length)}
      </span>
      {title.slice(index + needle.length)}
    </>
  );
}

export default function SearchSuggestions({
  query,
  isVisible,
  onSelect,
  onClose,
  onEnterKey,
  className = 'left-0 right-0',
}: SearchSuggestionsProps) {
  const [result, setResult] = useState<{
    query: string;
    items: SearchSuggestion[];
  }>({ query: '', items: [] });
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const trimmed = query.trim();
  // 只显示与当前输入对应的结果，避免旧请求的结果闪现
  const suggestions = useMemo(
    () => (result.query === trimmed ? result.items : []),
    [result, trimmed],
  );
  const open = isVisible && suggestions.length > 0;

  useEffect(() => {
    if (!isVisible || !trimmed) return;

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(
          `/api/search/suggestions?q=${encodeURIComponent(trimmed)}`,
          { signal: controller.signal },
        );
        const data = response.ok ? await response.json() : null;
        setResult({
          query: trimmed,
          items: Array.isArray(data?.suggestions) ? data.suggestions : [],
        });
        setActiveIndex(-1);
      } catch {
        // 请求被取消或网络错误时保持不显示
      }
    }, DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [trimmed, isVisible]);

  // 点击外部关闭（搜索框和下拉在同一个父容器里，点搜索框不算外部）
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const wrapper = containerRef.current?.parentElement;
      if (wrapper && !wrapper.contains(event.target as Node)) onClose();
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [open, onClose]);

  // 键盘：↑↓ 选择，Enter 确认，Esc 关闭；只在焦点位于搜索框所在容器内时响应
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const wrapper = containerRef.current?.parentElement;
      if (!wrapper?.contains(document.activeElement)) return;
      if (event.isComposing) return;

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setActiveIndex((prev) => {
          const next = prev + step;
          if (next < -1) return suggestions.length - 1;
          if (next >= suggestions.length) return -1;
          return next;
        });
      } else if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        const picked = suggestions[activeIndex];
        if (picked) onSelect(picked.title);
        else onEnterKey();
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [open, suggestions, activeIndex, onSelect, onClose, onEnterKey]);

  if (!open) return null;

  return (
    <div
      ref={containerRef}
      id={listId}
      role='listbox'
      aria-label='搜索建议'
      className={`absolute top-full z-[600] mt-2 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1.5 shadow-[0_20px_48px_rgba(0,0,0,0.55)] backdrop-blur-xl ${className}`}
    >
      {suggestions.map((item, index) => (
        <button
          key={item.id}
          type='button'
          role='option'
          aria-selected={index === activeIndex}
          onMouseEnter={() => setActiveIndex(index)}
          onClick={() => onSelect(item.title)}
          className={`flex w-full items-center gap-3 rounded-xl px-2 py-1.5 text-left transition-colors ${
            index === activeIndex ? 'bg-white/[0.08]' : ''
          }`}
        >
          <div className='relative h-12 w-8 shrink-0 overflow-hidden rounded-md bg-white/[0.05]'>
            {item.poster && (
              <ExternalImage
                src={item.poster}
                alt=''
                fill
                sizes='32px'
                proxyWidth={96}
                referrerPolicy='no-referrer'
                className='object-cover'
              />
            )}
          </div>
          <div className='min-w-0 flex-1'>
            <div className='truncate text-sm text-[var(--ink-secondary)]'>
              <HighlightedTitle title={item.title} query={trimmed} />
            </div>
            <div className='mt-0.5 text-xs tabular-nums text-[var(--ink-muted)]'>
              {[item.year, item.episodes > 0 ? `共 ${item.episodes} 集` : '']
                .filter(Boolean)
                .join(' · ') || ' '}
            </div>
          </div>
        </button>
      ))}
    </div>
  );
}
