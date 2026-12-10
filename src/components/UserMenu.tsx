'use client';

import { KeyRound, LogOut, Settings, Shield, User } from 'lucide-react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { getAuthInfoFromBrowserCookie } from '@/lib/auth';
import { CURRENT_VERSION } from '@/lib/version';
import { checkForUpdates, UpdateStatus } from '@/lib/version_check';

const SettingsModal = dynamic(
  () => import('./user-menu/SettingsModal').then((mod) => mod.SettingsModal),
  { ssr: false },
);

const ChangePasswordModal = dynamic(
  () =>
    import('./user-menu/ChangePasswordModal').then(
      (mod) => mod.ChangePasswordModal,
    ),
  { ssr: false },
);

const VersionModal = dynamic(
  () => import('./user-menu/VersionModal').then((mod) => mod.VersionModal),
  { ssr: false },
);

interface AuthInfo {
  username?: string;
  role?: 'owner' | 'admin' | 'user' | 'guest';
}

interface RuntimeConfigAuth {
  STORAGE_TYPE?: string;
  AUTH_MODE?: string;
  PUBLIC_ALLOW_ADMIN?: boolean;
}

function getRoleText(role?: string): string {
  switch (role) {
    case 'owner':
      return '站长';
    case 'admin':
      return '管理员';
    case 'user':
      return '用户';
    case 'guest':
      return '访客';
    default:
      return '';
  }
}

export const UserMenu: React.FC = () => {
  const router = useRouter();
  const menuContainerRef = useRef<HTMLDivElement>(null);
  const triggerButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const [isOpen, setIsOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isChangePasswordOpen, setIsChangePasswordOpen] = useState(false);
  const [isVersionOpen, setIsVersionOpen] = useState(false);

  const [authInfo, setAuthInfo] = useState<AuthInfo | null>(null);
  const [storageType, setStorageType] = useState<string>('localstorage');
  const [authMode, setAuthMode] = useState<'password' | 'public'>('password');
  const [publicAllowAdmin, setPublicAllowAdmin] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<{
    status: UpdateStatus;
  } | null>(null);
  const [isChecking, setIsChecking] = useState(true);

  useEffect(() => {
    const auth = getAuthInfoFromBrowserCookie();
    setAuthInfo(auth);

    const runtimeConfig = (
      window as typeof window & { RUNTIME_CONFIG?: RuntimeConfigAuth }
    ).RUNTIME_CONFIG;
    setStorageType(runtimeConfig?.STORAGE_TYPE || 'localstorage');
    setAuthMode(runtimeConfig?.AUTH_MODE === 'public' ? 'public' : 'password');
    setPublicAllowAdmin(runtimeConfig?.PUBLIC_ALLOW_ADMIN === true);
  }, []);

  useEffect(() => {
    let active = true;
    checkForUpdates()
      .then((status) => {
        if (active) setUpdateStatus(status);
      })
      .catch(() => {
        // 静默忽略版本检查失败
      })
      .finally(() => {
        if (active) setIsChecking(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // 点击外部或按 Esc 关闭菜单
  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (
        menuContainerRef.current &&
        event.target instanceof Node &&
        !menuContainerRef.current.contains(event.target)
      ) {
        setIsOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setIsOpen(false);
        triggerButtonRef.current?.focus();
        return;
      }

      if (
        event.key !== 'ArrowDown' &&
        event.key !== 'ArrowUp' &&
        event.key !== 'Home' &&
        event.key !== 'End'
      ) {
        return;
      }

      const menu = menuRef.current;
      if (!menu) return;
      const items = Array.from(
        menu.querySelectorAll('[role="menuitem"]'),
      ).filter((el): el is HTMLElement => el instanceof HTMLElement);
      if (items.length === 0) return;

      event.preventDefault();
      const activeEl = document.activeElement;
      const currentIndex =
        activeEl instanceof HTMLElement ? items.indexOf(activeEl) : -1;

      let nextIndex = 0;
      if (event.key === 'ArrowDown') {
        nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % items.length;
      } else if (event.key === 'ArrowUp') {
        nextIndex =
          currentIndex === -1
            ? items.length - 1
            : (currentIndex - 1 + items.length) % items.length;
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = items.length - 1;
      }

      items[nextIndex]?.focus();
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  const handleLogout = async () => {
    try {
      await fetch('/api/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
    } catch {
      // 忽略网络错误，直接跳转刷新
    }
    window.location.href = '/';
  };

  const showAdminPanel =
    authMode === 'public'
      ? publicAllowAdmin
      : authInfo?.role === 'owner' || authInfo?.role === 'admin';

  const showChangePassword =
    authMode !== 'public' &&
    authInfo?.role !== 'owner' &&
    storageType !== 'localstorage';

  const displayRole =
    authMode === 'public' ? 'guest' : authInfo?.role || 'user';
  const displayName =
    authMode === 'public' ? '访客' : authInfo?.username || 'default';

  const hasUpdate =
    !isChecking && updateStatus?.status === UpdateStatus.HAS_UPDATE;

  return (
    <>
      <div ref={menuContainerRef} className='relative'>
        <button
          ref={triggerButtonRef}
          type='button'
          onClick={() => setIsOpen((prev) => !prev)}
          aria-label='用户菜单'
          aria-expanded={isOpen}
          aria-haspopup='menu'
          className='relative inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-white/[0.05] text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-white/[0.1] hover:text-[var(--ink-primary)]'
        >
          <User className='h-4 w-4' aria-hidden='true' />
          {hasUpdate && (
            <span
              aria-hidden='true'
              className='absolute top-0.5 right-0.5 h-2 w-2 rounded-full bg-amber-400 ring-2 ring-[var(--bg-canvas)]'
            />
          )}
        </button>

        {isOpen && (
          <div
            ref={menuRef}
            role='menu'
            className='absolute right-0 mt-2 w-56 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[0_20px_48px_rgba(0,0,0,0.6)] backdrop-blur-xl select-none z-1001'
          >
            {/* 用户信息 */}
            <div className='border-b border-[var(--border-subtle)] bg-white/[0.03] px-3.5 py-3'>
              <div className='flex items-center justify-between gap-2'>
                <span className='text-[11px] font-medium uppercase tracking-wider text-[var(--ink-muted)]'>
                  当前用户
                </span>
                <span className='rounded-full border border-[var(--border-subtle)] bg-white/[0.06] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)]'>
                  {getRoleText(displayRole)}
                </span>
              </div>
              <div className='mt-1.5 flex items-baseline justify-between gap-2'>
                <div className='truncate text-sm font-semibold text-[var(--ink-primary)]'>
                  {displayName}
                </div>
                <div className='shrink-0 text-[11px] text-[var(--ink-muted)]'>
                  {storageType === 'localstorage' ? '本地存储' : storageType}
                </div>
              </div>
            </div>

            {/* 菜单操作 */}
            <div className='p-1.5'>
              <button
                type='button'
                role='menuitem'
                onClick={() => {
                  setIsOpen(false);
                  setIsSettingsOpen(true);
                }}
                className='flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm font-medium text-[var(--ink-primary)] transition-colors hover:bg-white/[0.07]'
              >
                <Settings
                  className='h-4 w-4 text-[var(--ink-secondary)]'
                  aria-hidden='true'
                />
                <span>设置</span>
              </button>

              {showAdminPanel && (
                <button
                  type='button'
                  role='menuitem'
                  onClick={() => {
                    setIsOpen(false);
                    router.push('/admin');
                  }}
                  className='flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm font-medium text-[var(--ink-primary)] transition-colors hover:bg-white/[0.07]'
                >
                  <Shield
                    className='h-4 w-4 text-[var(--ink-secondary)]'
                    aria-hidden='true'
                  />
                  <span>管理面板</span>
                </button>
              )}

              {showChangePassword && (
                <button
                  type='button'
                  role='menuitem'
                  onClick={() => {
                    setIsOpen(false);
                    setIsChangePasswordOpen(true);
                  }}
                  className='flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm font-medium text-[var(--ink-primary)] transition-colors hover:bg-white/[0.07]'
                >
                  <KeyRound
                    className='h-4 w-4 text-[var(--ink-secondary)]'
                    aria-hidden='true'
                  />
                  <span>修改密码</span>
                </button>
              )}

              {authMode !== 'public' && (
                <>
                  <div className='my-1.5 border-t border-[var(--border-subtle)]' />
                  <button
                    type='button'
                    role='menuitem'
                    onClick={() => void handleLogout()}
                    className='flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm font-medium text-red-400 transition-colors hover:bg-red-500/10'
                  >
                    <LogOut className='h-4 w-4' aria-hidden='true' />
                    <span>登出</span>
                  </button>
                </>
              )}

              <div className='my-1.5 border-t border-[var(--border-subtle)]' />

              <button
                type='button'
                role='menuitem'
                onClick={() => {
                  setIsOpen(false);
                  setIsVersionOpen(true);
                }}
                className='flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-1.5 text-xs text-[var(--ink-muted)] transition-colors hover:bg-white/[0.05] hover:text-[var(--ink-secondary)]'
              >
                <span className='font-mono tabular-nums'>
                  v{CURRENT_VERSION}
                </span>
                {hasUpdate && (
                  <span className='h-1.5 w-1.5 rounded-full bg-amber-400' />
                )}
              </button>
            </div>
          </div>
        )}
      </div>

      {isSettingsOpen && (
        <SettingsModal
          open={isSettingsOpen}
          onClose={() => setIsSettingsOpen(false)}
        />
      )}

      {isChangePasswordOpen && (
        <ChangePasswordModal
          open={isChangePasswordOpen}
          onClose={() => setIsChangePasswordOpen(false)}
          onSuccessLogout={handleLogout}
        />
      )}

      {isVersionOpen && (
        <VersionModal
          open={isVersionOpen}
          onClose={() => setIsVersionOpen(false)}
        />
      )}
    </>
  );
};
