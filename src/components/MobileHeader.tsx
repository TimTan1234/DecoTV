'use client';

import { Search } from 'lucide-react';
import Link from 'next/link';

import { BackButton } from './BackButton';
import { useSite } from './SiteProvider';
import { UserMenu } from './UserMenu';

interface MobileHeaderProps {
  showBackButton?: boolean;
}

const MobileHeader = ({ showBackButton = false }: MobileHeaderProps) => {
  const { siteName } = useSite();

  return (
    <header className='md:hidden fixed top-0 left-0 right-0 z-999 w-full border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] backdrop-blur-md pt-[env(safe-area-inset-top)]'>
      <div className='flex h-12 items-center justify-between gap-3 px-4'>
        {/* 左侧：返回按钮（按需）+ 紧凑单色品牌标识 */}
        <div className='flex min-w-0 items-center gap-2'>
          {showBackButton && <BackButton />}
          <Link
            href='/'
            prefetch={true}
            className='truncate text-base font-semibold tracking-tight text-[var(--ink-primary)] transition-opacity hover:opacity-85'
          >
            {siteName || 'DecoTV'}
          </Link>
        </div>

        {/* 右侧：搜索入口 + 用户头像 */}
        <div className='flex shrink-0 items-center gap-2'>
          <Link
            href='/search'
            prefetch={true}
            aria-label='搜索影片'
            className='inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-3 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]'
          >
            <Search className='h-3.5 w-3.5 shrink-0' aria-hidden='true' />
            <span>搜索</span>
          </Link>
          <UserMenu />
        </div>
      </div>
    </header>
  );
};

export default MobileHeader;
