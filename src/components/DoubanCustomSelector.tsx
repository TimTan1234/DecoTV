'use client';

import React, { useEffect, useRef } from 'react';

interface CustomCategory {
  name: string;
  type: 'movie' | 'tv';
  query: string;
}

interface DoubanCustomSelectorProps {
  customCategories: CustomCategory[];
  primarySelection?: string;
  secondarySelection?: string;
  onPrimaryChange: (value: string) => void;
  onSecondaryChange: (value: string) => void;
}

const DoubanCustomSelector: React.FC<DoubanCustomSelectorProps> = ({
  customCategories,
  primarySelection,
  secondarySelection,
  onPrimaryChange,
  onSecondaryChange,
}) => {
  // 二级选择器滚动容器的ref
  const secondaryScrollContainerRef = useRef<HTMLDivElement>(null);

  // 根据 customCategories 生成一级选择器选项（按 type 分组，电影优先）
  const primaryOptions = React.useMemo(() => {
    const types = Array.from(new Set(customCategories.map((cat) => cat.type)));
    // 确保电影类型排在前面
    const sortedTypes = types.sort((a, b) => {
      if (a === 'movie' && b !== 'movie') return -1;
      if (a !== 'movie' && b === 'movie') return 1;
      return 0;
    });
    return sortedTypes.map((type) => ({
      label: type === 'movie' ? '电影' : '剧集',
      value: type,
    }));
  }, [customCategories]);

  // 根据选中的一级选项生成二级选择器选项
  const secondaryOptions = React.useMemo(() => {
    if (!primarySelection) return [];
    return customCategories
      .filter((cat) => cat.type === primarySelection)
      .map((cat) => ({
        label: cat.name || cat.query,
        value: cat.query,
      }));
  }, [customCategories, primarySelection]);

  // 处理二级选择器的鼠标滚轮事件（仅在容器可横向滚动时拦截）
  const handleSecondaryWheel = React.useCallback((e: WheelEvent) => {
    const container = secondaryScrollContainerRef.current;
    if (!container || container.scrollWidth <= container.clientWidth) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const scrollAmount = e.deltaY * 2;
    container.scrollLeft += scrollAmount;
  }, []);

  // 添加二级选择器的鼠标滚轮事件监听器
  useEffect(() => {
    const scrollContainer = secondaryScrollContainerRef.current;
    if (!scrollContainer) return;

    scrollContainer.addEventListener('wheel', handleSecondaryWheel, {
      passive: false,
    });

    return () => {
      scrollContainer.removeEventListener('wheel', handleSecondaryWheel);
    };
  }, [handleSecondaryWheel, secondaryOptions.length]);

  // 渲染胶囊式选择器
  const renderCapsuleSelector = (
    options: { label: string; value: string }[],
    activeValue: string | undefined,
    onChange: (value: string) => void,
  ) => {
    return (
      <div className='relative inline-flex rounded-full border border-[var(--border-subtle)] bg-white/[0.04] p-0.5 sm:p-1 backdrop-blur-sm'>
        {options.map((option) => {
          const isActive = activeValue === option.value;
          return (
            <button
              key={option.value}
              type='button'
              onClick={() => onChange(option.value)}
              className={`relative z-10 min-h-[34px] px-3 py-1.5 sm:px-4 text-xs sm:text-sm font-medium rounded-full transition-colors whitespace-nowrap ${
                isActive
                  ? 'bg-[var(--action)] text-[var(--action-ink)] font-semibold cursor-default'
                  : 'text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)] cursor-pointer'
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    );
  };

  // 如果没有自定义分类，则不渲染任何内容
  if (!customCategories || customCategories.length === 0) {
    return null;
  }

  return (
    <div className='space-y-4 sm:space-y-6'>
      {/* 两级选择器包装 */}
      <div className='space-y-3 sm:space-y-4'>
        {/* 一级选择器 */}
        <div className='flex flex-col sm:flex-row sm:items-center gap-2'>
          <span className='text-xs sm:text-sm font-medium text-[var(--ink-secondary)] min-w-12'>
            类型
          </span>
          <div className='overflow-x-auto no-scrollbar'>
            {renderCapsuleSelector(
              primaryOptions,
              primarySelection || primaryOptions[0]?.value,
              onPrimaryChange,
            )}
          </div>
        </div>

        {/* 二级选择器 */}
        {secondaryOptions.length > 0 && (
          <div className='flex flex-col sm:flex-row sm:items-center gap-2'>
            <span className='text-xs sm:text-sm font-medium text-[var(--ink-secondary)] min-w-12'>
              片单
            </span>
            <div
              ref={secondaryScrollContainerRef}
              className='overflow-x-auto no-scrollbar'
            >
              {renderCapsuleSelector(
                secondaryOptions,
                secondarySelection || secondaryOptions[0]?.value,
                onSecondaryChange,
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default DoubanCustomSelector;
