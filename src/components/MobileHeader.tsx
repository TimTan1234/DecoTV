'use client';

import { Search } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

import { BackButton } from './BackButton';
import { useSite } from './SiteProvider';
import { UserMenu } from './UserMenu';

interface MobileHeaderProps {
  showBackButton?: boolean;
}

const noopSubscribe = () => () => undefined;

const iconButtonClass =
  'inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-white/[0.05] text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-white/[0.1] hover:text-[var(--ink-primary)]';

const MobileHeader = ({ showBackButton = false }: MobileHeaderProps) => {
  const { siteName } = useSite();
  // 挂到 body：页面切换动画给内容加 transform 时，fixed 定位不会跟着页面跑
  const isClient = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
  // 页面顶部时与背景融为一体，滚动后才出现分隔线
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 4);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const header = (
    <header
      className={`md:hidden fixed top-0 left-0 right-0 z-999 w-full border-b pt-[env(safe-area-inset-top)] backdrop-blur-xl backdrop-saturate-150 transition-[background-color,border-color] duration-300 ${
        scrolled
          ? 'border-[var(--border-subtle)] bg-[rgb(11_12_15/0.78)]'
          : 'border-transparent bg-[rgb(11_12_15/0.92)]'
      }`}
    >
      <div className='flex h-12 items-center justify-between gap-3 px-4'>
        {/* 左侧：返回按钮（按需）+ 图标与站名 */}
        <div className='flex min-w-0 items-center gap-1.5'>
          {showBackButton && <BackButton />}
          <Link
            href='/'
            prefetch={true}
            className='flex min-w-0 items-center gap-2 transition-opacity active:opacity-70'
          >
            <Image
              src='/icons/icon-192x192.png'
              alt=''
              width={26}
              height={26}
              priority
              className='h-[26px] w-[26px] shrink-0 rounded-[7px] ring-1 ring-white/10'
            />
            <span className='truncate text-[17px] font-semibold tracking-[-0.02em] text-[var(--ink-primary)]'>
              {siteName || 'DecoTV'}
            </span>
          </Link>
        </div>

        {/* 右侧：搜索 + 用户菜单，统一圆形图标按钮 */}
        <div className='flex shrink-0 items-center gap-2'>
          <Link
            href='/search'
            prefetch={true}
            aria-label='搜索影片'
            className={iconButtonClass}
          >
            <Search className='h-4 w-4' aria-hidden='true' />
          </Link>
          <UserMenu />
        </div>
      </div>
    </header>
  );

  return isClient ? createPortal(header, document.body) : header;
};

export default MobileHeader;
