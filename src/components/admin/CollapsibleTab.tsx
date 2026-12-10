'use client';

import { ChevronDown, ChevronUp } from 'lucide-react';
import React from 'react';

// 可折叠标签组件
export interface CollapsibleTabProps {
  title: string;
  icon?: React.ReactNode;
  isExpanded: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}

export const CollapsibleTab = ({
  title,
  icon,
  isExpanded,
  onToggle,
  children,
}: CollapsibleTabProps) => {
  return (
    <div className='rounded-2xl mb-4 overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-surface)] backdrop-blur-md'>
      <button
        type='button'
        aria-expanded={isExpanded}
        onClick={onToggle}
        className='w-full px-6 py-4 flex items-center justify-between bg-transparent hover:bg-white/[0.04] transition-colors text-left'
      >
        <div className='flex items-center gap-3'>
          {icon}
          <h3 className='text-lg font-medium text-[var(--ink-primary)]'>
            {title}
          </h3>
        </div>
        <div className='text-[var(--ink-secondary)]'>
          {isExpanded ? <ChevronUp size={20} /> : <ChevronDown size={20} />}
        </div>
      </button>

      {isExpanded && (
        <div className='px-6 py-4 border-t border-[var(--border-subtle)]'>
          {children}
        </div>
      )}
    </div>
  );
};
