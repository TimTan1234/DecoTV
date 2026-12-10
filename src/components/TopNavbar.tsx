'use client';

import {
  Bookmark,
  Cat,
  Clover,
  Film,
  Home,
  Search,
  Star,
  Tv,
} from 'lucide-react';
import { LayoutGroup, motion } from 'motion/react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  ComponentType,
  FormEvent,
  memo,
  MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { INFUSE_PILL_SPRING } from '@/lib/motion';

import FastLink from './FastLink';
import SourceBrowserIcon from './icons/SourceBrowserIcon';
import SearchSuggestions from './SearchSuggestions';
import { useSite } from './SiteProvider';
import { UserMenu } from './UserMenu';

interface NavItem {
  key: string;
  href: string;
  icon: ComponentType<{ className?: string }>;
  label: string;
}

const BASE_NAV_ITEMS: NavItem[] = [
  { key: 'home', href: '/', icon: Home, label: '首页' },
  { key: 'movie', href: '/douban?type=movie', icon: Film, label: '电影' },
  { key: 'tv', href: '/douban?type=tv', icon: Tv, label: '剧集' },
  { key: 'anime', href: '/douban?type=anime', icon: Cat, label: '动漫' },
  { key: 'show', href: '/douban?type=show', icon: Clover, label: '综艺' },
  {
    key: 'source-browser',
    href: '/source-browser',
    icon: SourceBrowserIcon,
    label: '源浏览',
  },
];

const CUSTOM_NAV_ITEM: NavItem = {
  key: 'custom',
  href: '/douban?type=custom',
  icon: Star,
  label: '自定义',
};

function computeActiveKey(pathname: string, type: string | null): string {
  if (pathname.startsWith('/douban')) {
    return type || 'movie';
  }
  if (pathname === '/') return 'home';
  if (pathname.startsWith('/source-browser')) return 'source-browser';
  if (pathname.startsWith('/me')) return 'me';
  return '';
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function TopNavbarSkeleton() {
  return (
    <header className='hidden md:block fixed top-0 left-0 right-0 z-900'>
      <div className='mx-auto max-w-7xl px-4 sm:px-6 lg:px-8'>
        <div className='mt-2.5 h-14 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] backdrop-blur-md' />
      </div>
    </header>
  );
}

function TopNavbar() {
  const { siteName } = useSite();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();

  const currentType = useMemo(() => searchParams.get('type'), [searchParams]);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const prefetchedSearchRef = useRef(false);

  const prefetchSearchRoute = useCallback(() => {
    if (prefetchedSearchRef.current) return;
    prefetchedSearchRef.current = true;
    router.prefetch('/search');
  }, [router]);

  const [mounted, setMounted] = useState(false);
  const [hasCustomCategories, setHasCustomCategories] = useState(false);
  const [activeTabKey, setActiveTabKey] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [showSuggestions, setShowSuggestions] = useState(false);

  // 客户端同步激活态与自定义分类（首帧渲染稳定结构，避免闪烁）
  useEffect(() => {
    setMounted(true);
    const runtimeConfig = (
      window as typeof window & {
        RUNTIME_CONFIG?: { CUSTOM_CATEGORIES?: unknown[] };
      }
    ).RUNTIME_CONFIG;
    if (
      Array.isArray(runtimeConfig?.CUSTOM_CATEGORIES) &&
      runtimeConfig.CUSTOM_CATEGORIES.length > 0
    ) {
      setHasCustomCategories(true);
    }
  }, []);

  useEffect(() => {
    if (!mounted) return;
    setActiveTabKey(computeActiveKey(pathname, currentType));
  }, [mounted, pathname, currentType]);

  // 空闲时预热高频路由，首次切页和进入搜索几乎零等待
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const navWithConnection = navigator as typeof navigator & {
      connection?: { saveData?: boolean };
    };
    if (navWithConnection.connection?.saveData) return;

    const warmRoutes = () => {
      const targets = [
        '/search',
        '/douban?type=movie',
        '/douban?type=tv',
        '/douban?type=anime',
        '/douban?type=show',
        '/source-browser',
        '/me',
      ];
      targets.forEach((route) => {
        if (route !== pathname) {
          router.prefetch(route);
        }
      });
      prefetchedSearchRef.current = true;
    };

    const win = window as typeof window & {
      requestIdleCallback?: (
        cb: () => void,
        opts?: { timeout: number },
      ) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(warmRoutes, { timeout: 2000 });
      return () => win.cancelIdleCallback?.(idleId);
    }

    const timerId = window.setTimeout(warmRoutes, 1000);
    return () => window.clearTimeout(timerId);
  }, [pathname, router]);

  // 快捷键 `/` 聚焦搜索框（焦点在输入控件内时不响应）
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== '/' ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.isComposing
      ) {
        return;
      }
      if (isEditableElement(event.target)) return;
      if (document.querySelector('dialog[open]')) return;

      const input = searchInputRef.current;
      if (!input) return;
      event.preventDefault();
      prefetchSearchRoute();
      input.focus();
      input.select();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [prefetchSearchRoute]);

  const navItems = useMemo(
    () =>
      hasCustomCategories
        ? [...BASE_NAV_ITEMS, CUSTOM_NAV_ITEM]
        : BASE_NAV_ITEMS,
    [hasCustomCategories],
  );

  const handleTabClick = useCallback(
    (itemKey: string, href?: string) => {
      return (e: MouseEvent) => {
        setActiveTabKey(itemKey);
        // 同在 /douban 下切换电影/剧集/动漫/综艺时直接改写 URL 参数，0ms 同步 useSearchParams，避免 RSC 往返
        if (
          href &&
          pathname === '/douban' &&
          href.startsWith('/douban?') &&
          e.button === 0 &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.shiftKey &&
          !e.altKey
        ) {
          e.preventDefault();
          window.history.pushState(null, '', href);
        }
      };
    },
    [pathname],
  );

  const goSearch = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      setShowSuggestions(false);
      if (trimmed) {
        setSearchQuery(trimmed);
        router.push(`/search?q=${encodeURIComponent(trimmed)}`);
      } else {
        router.push('/search');
      }
      searchInputRef.current?.blur();
    },
    [router],
  );

  const handleSearchSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      goSearch(searchQuery);
    },
    [goSearch, searchQuery],
  );

  const closeSuggestions = useCallback(() => setShowSuggestions(false), []);
  const submitTypedQuery = useCallback(
    () => goSearch(searchQuery),
    [goSearch, searchQuery],
  );

  const isMeActive = mounted && activeTabKey === 'me';

  return (
    <LayoutGroup id='top-navbar'>
      <motion.header
        layoutRoot
        className='hidden md:block fixed top-0 left-0 right-0 z-900'
      >
        <div className='mx-auto max-w-7xl px-4 sm:px-6 lg:px-8'>
          <div className='mt-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[0_10px_32px_-16px_rgba(0,0,0,0.65)] backdrop-blur-md'>
            <nav
              aria-label='主导航'
              className='flex h-14 items-center justify-between gap-3 px-4'
            >
              {/* 左侧：单色品牌标识 + 导航链接 */}
              <div className='flex min-w-0 items-center gap-4 lg:gap-6'>
                <FastLink
                  href='/'
                  prefetch={true}
                  onClick={handleTabClick('home')}
                  className='shrink-0 select-none text-lg font-semibold tracking-tight text-[var(--ink-primary)] transition-opacity hover:opacity-85'
                >
                  {siteName || 'DecoTV'}
                </FastLink>

                <motion.div
                  layoutScroll
                  className='flex min-w-0 items-center gap-1 overflow-x-auto no-scrollbar py-0.5'
                >
                  {navItems.map((item) => {
                    const Icon = item.icon;
                    const active = mounted && activeTabKey === item.key;

                    return (
                      <FastLink
                        key={item.key}
                        href={item.href}
                        prefetch={true}
                        onClick={handleTabClick(item.key, item.href)}
                        aria-current={active ? 'page' : undefined}
                        className={`relative inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition-colors lg:px-3.5 lg:text-sm ${
                          active
                            ? 'text-[var(--action-ink)] font-semibold'
                            : 'text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]'
                        }`}
                      >
                        {active && (
                          <motion.span
                            layoutId='top-nav-active-pill'
                            transition={INFUSE_PILL_SPRING}
                            aria-hidden='true'
                            className='pointer-events-none absolute inset-0 rounded-full bg-[var(--action)]'
                          />
                        )}
                        <Icon className='relative z-10 h-3.5 w-3.5 shrink-0' />
                        <span className='relative z-10'>{item.label}</span>
                      </FastLink>
                    );
                  })}
                </motion.div>
              </div>

              {/* 右侧：紧凑搜索框 + 我的 + 用户菜单 */}
              <div className='flex shrink-0 items-center gap-2 lg:gap-2.5'>
                <form
                  onSubmit={handleSearchSubmit}
                  role='search'
                  className='relative flex items-center'
                >
                  <Search
                    className='pointer-events-none absolute left-3 h-3.5 w-3.5 text-[var(--ink-muted)]'
                    aria-hidden='true'
                  />
                  <input
                    ref={searchInputRef}
                    type='search'
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setShowSuggestions(Boolean(e.target.value.trim()));
                    }}
                    onMouseEnter={prefetchSearchRoute}
                    onFocus={() => {
                      setSearchFocused(true);
                      setShowSuggestions(Boolean(searchQuery.trim()));
                      prefetchSearchRoute();
                    }}
                    onBlur={() => setSearchFocused(false)}
                    placeholder='搜索影片'
                    autoComplete='off'
                    aria-label='搜索影片'
                    className='h-9 w-36 rounded-full border border-[var(--border-subtle)] bg-white/[0.04] pl-8 pr-8 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-all focus:w-52 focus:border-[var(--border-strong)] focus:bg-white/[0.08] focus:outline-none lg:w-44 lg:text-[13px] lg:focus:w-60'
                  />
                  {!searchFocused && !searchQuery && (
                    <kbd
                      aria-hidden='true'
                      className='pointer-events-none absolute right-2.5 hidden rounded border border-[var(--border-subtle)] bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] leading-none text-[var(--ink-muted)] lg:inline-block'
                    >
                      /
                    </kbd>
                  )}
                  <SearchSuggestions
                    query={searchQuery}
                    isVisible={showSuggestions}
                    onSelect={goSearch}
                    onClose={closeSuggestions}
                    onEnterKey={submitTypedQuery}
                    className='right-0 w-80'
                  />
                </form>

                <FastLink
                  href='/me'
                  prefetch={true}
                  onClick={handleTabClick('me')}
                  aria-current={isMeActive ? 'page' : undefined}
                  className={`relative inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition-colors ${
                    isMeActive
                      ? 'text-[var(--action-ink)] font-semibold'
                      : 'text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  {isMeActive && (
                    <motion.span
                      layoutId='top-nav-active-pill'
                      transition={INFUSE_PILL_SPRING}
                      aria-hidden='true'
                      className='pointer-events-none absolute inset-0 rounded-full bg-[var(--action)]'
                    />
                  )}
                  <Bookmark className='relative z-10 h-3.5 w-3.5 shrink-0' />
                  <span className='relative z-10'>我的</span>
                </FastLink>

                <UserMenu />
              </div>
            </nav>
          </div>
        </div>
      </motion.header>
    </LayoutGroup>
  );
}

export default memo(TopNavbar);
