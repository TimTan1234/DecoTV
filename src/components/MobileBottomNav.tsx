'use client';

import { Bookmark, Compass, Home } from 'lucide-react';
import { LayoutGroup, motion } from 'motion/react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  ComponentType,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';

import { INFUSE_PILL_SPRING } from '@/lib/motion';

import SourceBrowserIcon from './icons/SourceBrowserIcon';

interface NavItem {
  icon: ComponentType<{ className?: string }>;
  label: string;
  href: string;
}

interface MobileBottomNavProps {
  activePath?: string;
}

const MOBILE_NAV_ITEMS: NavItem[] = [
  { icon: Home, label: '首页', href: '/' },
  { icon: Compass, label: '片库', href: '/douban' },
  { icon: SourceBrowserIcon, label: '源浏览', href: '/source-browser' },
  { icon: Bookmark, label: '我的', href: '/me' },
];

const noopSubscribe = () => () => undefined;

const MobileBottomNav = ({ activePath }: MobileBottomNavProps) => {
  // 挂到 body：页面切换动画给内容加 transform 时，fixed 定位不会跟着页面跑
  const isClient = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
  const pathname = usePathname();
  const baseViewportHeightRef = useRef<number>(0);
  const [isKeyboardOpen, setIsKeyboardOpen] = useState(false);

  const currentActive = activePath ?? pathname;

  const isActive = useCallback(
    (href: string) => {
      const decodedActive = decodeURIComponent(currentActive);
      if (href === '/') return decodedActive === '/';
      if (href === '/douban') return decodedActive.startsWith('/douban');
      if (href === '/source-browser') {
        return decodedActive.startsWith('/source-browser');
      }
      if (href === '/me') return decodedActive.startsWith('/me');
      return decodedActive === href;
    },
    [currentActive],
  );

  // 移动端软键盘弹出时隐藏底部导航栏，避免悬浮在键盘上方遮挡内容
  useEffect(() => {
    const isTextEntryElement = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      if (target.tagName === 'TEXTAREA') return true;
      if (target.tagName === 'INPUT') {
        const type = (target as HTMLInputElement).type.toLowerCase();
        return ![
          'button',
          'checkbox',
          'color',
          'file',
          'hidden',
          'image',
          'radio',
          'range',
          'reset',
          'submit',
        ].includes(type);
      }
      return false;
    };

    const getViewportHeight = () =>
      window.visualViewport?.height ?? window.innerHeight;

    baseViewportHeightRef.current = getViewportHeight();

    const updateKeyboardState = () => {
      const currentHeight = getViewportHeight();
      const inputFocused = isTextEntryElement(document.activeElement);

      if (!inputFocused) {
        if (currentHeight > baseViewportHeightRef.current) {
          baseViewportHeightRef.current = currentHeight;
        }
        setIsKeyboardOpen(false);
        return;
      }

      const heightDrop = baseViewportHeightRef.current - currentHeight;
      setIsKeyboardOpen(heightDrop > 120);
    };

    const handleOrientationChange = () => {
      baseViewportHeightRef.current = getViewportHeight();
      updateKeyboardState();
    };

    const handleFocusOut = () => {
      window.setTimeout(updateKeyboardState, 0);
    };

    const vv = window.visualViewport;
    vv?.addEventListener('resize', updateKeyboardState);
    window.addEventListener('resize', updateKeyboardState);
    window.addEventListener('orientationchange', handleOrientationChange);
    document.addEventListener('focusin', updateKeyboardState);
    document.addEventListener('focusout', handleFocusOut);

    return () => {
      vv?.removeEventListener('resize', updateKeyboardState);
      window.removeEventListener('resize', updateKeyboardState);
      window.removeEventListener('orientationchange', handleOrientationChange);
      document.removeEventListener('focusin', updateKeyboardState);
      document.removeEventListener('focusout', handleFocusOut);
    };
  }, []);

  if (isKeyboardOpen) {
    return null;
  }

  const nav = (
    <LayoutGroup id='mobile-bottom-nav'>
      <nav
        aria-label='移动端主导航'
        className='md:hidden fixed left-1/2 z-600 w-[min(22rem,calc(100vw-1.5rem))] -translate-x-1/2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[0_14px_36px_rgba(0,0,0,0.55)] backdrop-blur-md'
        style={{
          bottom: 'calc(0.875rem + env(safe-area-inset-bottom))',
        }}
      >
        <motion.div layoutRoot className='grid grid-cols-4 gap-1 p-1.5'>
          {MOBILE_NAV_ITEMS.map((item) => {
            const active = isActive(item.href);
            const Icon = item.icon;

            return (
              <Link
                key={item.href}
                href={item.href}
                prefetch={true}
                aria-current={active ? 'page' : undefined}
                className={`relative flex flex-col items-center justify-center gap-0.5 rounded-full px-2 py-1.5 text-[11px] font-medium transition-colors active:scale-95 ${
                  active
                    ? 'text-[var(--action-ink)] font-semibold'
                    : 'text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]'
                }`}
              >
                {active && (
                  <motion.span
                    layoutId='mobile-nav-active-pill'
                    transition={INFUSE_PILL_SPRING}
                    aria-hidden='true'
                    className='pointer-events-none absolute inset-0 rounded-full bg-[var(--action)]'
                  />
                )}
                <Icon className='relative z-10 h-4 w-4 shrink-0' />
                <span className='relative z-10 whitespace-nowrap'>
                  {item.label}
                </span>
              </Link>
            );
          })}
        </motion.div>
      </nav>
    </LayoutGroup>
  );

  return isClient ? createPortal(nav, document.body) : nav;
};

export default MobileBottomNav;
