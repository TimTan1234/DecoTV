'use client';

import {
  ArrowDownWideNarrow,
  ArrowUpDown,
  ArrowUpNarrowWide,
  ChevronDown,
} from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useModalVariant } from '@/hooks/useModalVariant';

import { Modal } from '@/components/ui/Modal';

export type SearchFilterKey =
  | 'source'
  | 'title'
  | 'year'
  | 'resolution'
  | 'yearOrder';

export interface SearchFilterOption {
  label: string;
  value: string;
}

export interface SearchFilterCategory {
  key: SearchFilterKey;
  label: string;
  options: SearchFilterOption[];
}

interface SearchResultFilterProps {
  categories: SearchFilterCategory[];
  values: Partial<Record<SearchFilterKey, string>>;
  onChange: (values: Record<SearchFilterKey, string>) => void;
}

const DEFAULTS: Record<SearchFilterKey, string> = {
  source: 'all',
  title: 'all',
  year: 'all',
  resolution: 'all',
  yearOrder: 'none',
};

const SearchResultFilter: React.FC<SearchResultFilterProps> = ({
  categories,
  values,
  onChange,
}) => {
  const modalVariant = useModalVariant();
  const isMobileSheet = modalVariant === 'sheet';

  const [activeCategory, setActiveCategory] = useState<SearchFilterKey | null>(
    null,
  );
  const [dropdownPosition, setDropdownPosition] = useState<{
    x: number;
    y: number;
    width: number;
  }>({ x: 0, y: 0, width: 0 });
  const categoryRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const dropdownRef = useRef<HTMLDivElement>(null);

  const mergedValues = useMemo(() => {
    return {
      ...DEFAULTS,
      ...values,
    } as Record<SearchFilterKey, string>;
  }, [values]);

  const calculateDropdownPosition = (categoryKey: SearchFilterKey) => {
    const element = categoryRefs.current[categoryKey];
    if (element) {
      const rect = element.getBoundingClientRect();
      const viewportWidth = window.innerWidth;
      const minWidth = categoryKey === 'title' ? 400 : 240;
      const dropdownWidth = Math.max(rect.width, minWidth);

      let x = rect.left;
      if (x + dropdownWidth > viewportWidth - 16) {
        x = Math.max(16, viewportWidth - dropdownWidth - 16);
      }

      setDropdownPosition({
        x,
        y: rect.bottom + 6,
        width: rect.width,
      });
    }
  };

  const handleCategoryClick = (categoryKey: SearchFilterKey) => {
    if (activeCategory === categoryKey) {
      setActiveCategory(null);
    } else {
      setActiveCategory(categoryKey);
      if (!isMobileSheet) {
        calculateDropdownPosition(categoryKey);
      }
    }
  };

  const handleOptionSelect = (
    categoryKey: SearchFilterKey,
    optionValue: string,
  ) => {
    const newValues = {
      ...mergedValues,
      [categoryKey]: optionValue,
    } as Record<SearchFilterKey, string>;
    onChange(newValues);
    setActiveCategory(null);
  };

  const getDisplayText = (categoryKey: SearchFilterKey) => {
    const category = categories.find((cat) => cat.key === categoryKey);
    if (!category) return '';
    const value = mergedValues[categoryKey];
    if (!value || value === DEFAULTS[categoryKey]) return category.label;
    const option = category.options.find((opt) => opt.value === value);
    return option?.label || category.label;
  };

  const isDefaultValue = (categoryKey: SearchFilterKey) => {
    const value = mergedValues[categoryKey];
    return !value || value === DEFAULTS[categoryKey];
  };

  const isOptionSelected = (
    categoryKey: SearchFilterKey,
    optionValue: string,
  ) => {
    const value = mergedValues[categoryKey] ?? DEFAULTS[categoryKey];
    return value === optionValue;
  };

  // 桌面端浮层在 window 滚动、resize、点击外部或按 Esc 时关闭
  useEffect(() => {
    if (isMobileSheet || !activeCategory) return;

    const handleScroll = () => {
      setActiveCategory(null);
    };
    const handleResize = () => {
      calculateDropdownPosition(activeCategory);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setActiveCategory(null);
      }
    };
    const handleClickOutside = (event: MouseEvent) => {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(event.target as Node) &&
        !Object.values(categoryRefs.current).some(
          (ref) => ref && ref.contains(event.target as Node),
        )
      ) {
        setActiveCategory(null);
      }
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleResize);
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleResize);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [activeCategory, isMobileSheet]);

  const activeCategoryMeta = useMemo(
    () => categories.find((cat) => cat.key === activeCategory) || null,
    [categories, activeCategory],
  );

  const renderOptionsGrid = (category: SearchFilterCategory) => (
    <div className='grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 gap-1.5 sm:gap-2'>
      {category.options.map((option) => {
        const selected = isOptionSelected(category.key, option.value);
        return (
          <button
            key={option.value}
            type='button'
            onClick={() => handleOptionSelect(category.key, option.value)}
            className={`px-3 py-2 text-xs sm:text-sm rounded-full transition-colors text-left truncate ${
              selected
                ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                : 'text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]'
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );

  return (
    <>
      <div className='relative flex flex-wrap items-center gap-1.5 sm:gap-2'>
        {categories.map((category) => {
          const isOpen = activeCategory === category.key;
          const isFiltered = !isDefaultValue(category.key);
          return (
            <div
              key={category.key}
              ref={(el) => {
                categoryRefs.current[category.key] = el;
              }}
              className='relative'
            >
              <button
                type='button'
                onClick={() => handleCategoryClick(category.key)}
                aria-expanded={isOpen}
                className={`inline-flex min-h-[34px] items-center gap-1 rounded-full px-3 py-1.5 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap ${
                  isFiltered
                    ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                    : isOpen
                      ? 'bg-white/[0.1] text-[var(--ink-primary)]'
                      : 'text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]'
                }`}
              >
                <span>{getDisplayText(category.key)}</span>
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform duration-200 ${
                    isOpen ? 'rotate-180' : ''
                  }`}
                  aria-hidden='true'
                />
              </button>
            </div>
          );
        })}

        {/* 通用年份排序切换按钮 */}
        <div className='relative'>
          <button
            type='button'
            onClick={() => {
              let next: string;
              switch (mergedValues.yearOrder) {
                case 'none':
                  next = 'desc';
                  break;
                case 'desc':
                  next = 'asc';
                  break;
                case 'asc':
                  next = 'none';
                  break;
                default:
                  next = 'desc';
              }
              onChange({ ...mergedValues, yearOrder: next });
            }}
            className={`inline-flex min-h-[34px] items-center gap-1 rounded-full px-3 py-1.5 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap ${
              mergedValues.yearOrder !== 'none'
                ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold'
                : 'text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]'
            }`}
            aria-label={
              mergedValues.yearOrder === 'none'
                ? '按年份排序'
                : mergedValues.yearOrder === 'desc'
                  ? '按年份降序'
                  : '按年份升序'
            }
          >
            <span>年份排序</span>
            {mergedValues.yearOrder === 'none' ? (
              <ArrowUpDown className='h-3.5 w-3.5' aria-hidden='true' />
            ) : mergedValues.yearOrder === 'desc' ? (
              <ArrowDownWideNarrow className='h-3.5 w-3.5' aria-hidden='true' />
            ) : (
              <ArrowUpNarrowWide className='h-3.5 w-3.5' aria-hidden='true' />
            )}
          </button>
        </div>
      </div>

      {/* 移动端：使用统一 ui/Modal 底部抽屉 */}
      {isMobileSheet && activeCategoryMeta && (
        <Modal
          open={Boolean(activeCategoryMeta)}
          onClose={() => setActiveCategory(null)}
          variant='sheet'
          title={`筛选 · ${activeCategoryMeta.label}`}
        >
          {renderOptionsGrid(activeCategoryMeta)}
        </Modal>
      )}

      {/* 桌面端：贴触发按钮的小下拉浮层（window 滚动 / Esc / 点外部关闭） */}
      {!isMobileSheet &&
        activeCategoryMeta &&
        createPortal(
          <div
            ref={dropdownRef}
            className='fixed z-[9999] flex max-h-[50vh] flex-col rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[0_20px_48px_rgba(0,0,0,0.55)] backdrop-blur-xl'
            style={{
              left: `${dropdownPosition.x}px`,
              top: `${dropdownPosition.y}px`,
              minWidth: `${Math.max(dropdownPosition.width, activeCategoryMeta.key === 'title' ? 400 : 240)}px`,
              maxWidth: '600px',
            }}
          >
            <div className='min-h-0 flex-1 overflow-y-auto p-3 sm:p-4'>
              {renderOptionsGrid(activeCategoryMeta)}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
};

export default SearchResultFilter;
