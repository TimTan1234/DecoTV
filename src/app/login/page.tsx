'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';

import { getSafeRedirectPath } from '@/lib/safe-redirect';

import { useSite } from '@/components/SiteProvider';
import { VersionDisplay } from '@/components/VersionDisplay';

function LoginPageClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [password, setPassword] = useState('');
  const [username, setUsername] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [shouldAskUsername, setShouldAskUsername] = useState(false);
  const [registrationEnabled, setRegistrationEnabled] = useState(false);
  const [authMode, setAuthMode] = useState<'password' | 'public'>('password');
  const [loginBackground, setLoginBackground] = useState<string>('');

  const { siteName } = useSite();

  // 在客户端挂载后设置配置
  useEffect(() => {
    // 从服务端获取配置
    fetch('/api/server-config')
      .then((res) => res.json())
      .then((data) => {
        const storageType = data.StorageType;
        const nextAuthMode = data.AuthMode === 'public' ? 'public' : 'password';
        setAuthMode(nextAuthMode);
        if (nextAuthMode === 'public') {
          router.replace('/');
          return;
        }
        setShouldAskUsername(!!storageType && storageType !== 'localstorage');
        setRegistrationEnabled(
          data.EnableRegistration && storageType !== 'localstorage',
        );
        // 设置登录背景图（仅当显式配置自定义背景图时使用，否则依赖 .bg-ambient）
        setLoginBackground(data.LoginBackground || '');
      })
      .catch(() => {
        // 失败时使用默认值
        setShouldAskUsername(false);
        setRegistrationEnabled(false);
      });
  }, [router]);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);

    if (!password || (shouldAskUsername && !username)) return;

    try {
      setLoading(true);
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password,
          ...(shouldAskUsername ? { username } : {}),
        }),
      });

      if (res.ok) {
        const redirect = getSafeRedirectPath(searchParams.get('redirect'));
        router.replace(redirect);
      } else if (res.status === 401) {
        setError('密码错误');
      } else {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? '服务器错误');
      }
    } catch {
      setError('网络错误，请稍后重试');
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className='bg-ambient relative min-h-dvh flex flex-col items-center justify-between gap-6 px-4 py-6'>
      {/* 自定义背景图 */}
      {loginBackground && (
        <>
          {/* 隐藏的 img 标签用于预加载和检测加载失败 */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={loginBackground}
            alt=''
            className='hidden'
            onError={() => setLoginBackground('')}
          />
          <div
            className='fixed inset-0 z-0'
            style={{
              backgroundImage: `url(${loginBackground})`,
              backgroundSize: 'cover',
              backgroundPosition: 'center',
              backgroundRepeat: 'no-repeat',
            }}
          >
            {/* 背景遮罩层，提升文字可读性 */}
            <div className='absolute inset-0 bg-black/65' />
          </div>
        </>
      )}

      <div className='relative z-10 flex w-full flex-1 items-center justify-center'>
        <div className='w-full max-w-md rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 sm:p-10 shadow-[0_24px_64px_rgba(0,0,0,0.55)] backdrop-blur-xl'>
          <h1 className='mb-8 text-center text-3xl font-semibold tracking-tight text-[var(--ink-primary)]'>
            {siteName}
          </h1>
          {authMode === 'public' ? (
            <div className='space-y-4 text-center'>
              <p className='text-sm text-[var(--ink-secondary)]'>
                当前已开启免登录家庭模式
              </p>
              <button
                type='button'
                onClick={() => router.replace('/')}
                className='btn-action inline-flex w-full justify-center py-3 text-sm sm:text-base disabled:opacity-50'
              >
                进入首页
              </button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className='space-y-5'>
              {shouldAskUsername && (
                <div>
                  <label htmlFor='username' className='sr-only'>
                    用户名
                  </label>
                  <input
                    id='username'
                    type='text'
                    autoComplete='username'
                    className='block w-full rounded-xl border border-[var(--border-subtle)] bg-white/[0.05] px-4 py-3 text-sm sm:text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors hover:border-[var(--border-strong)] focus:border-[var(--border-strong)]'
                    placeholder='输入用户名'
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                  />
                </div>
              )}

              <div>
                <label htmlFor='password' className='sr-only'>
                  密码
                </label>
                <input
                  id='password'
                  type='password'
                  autoComplete='current-password'
                  className='block w-full rounded-xl border border-[var(--border-subtle)] bg-white/[0.05] px-4 py-3 text-sm sm:text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors hover:border-[var(--border-strong)] focus:border-[var(--border-strong)]'
                  placeholder='输入访问密码'
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>

              {error && <p className='text-sm text-red-400'>{error}</p>}

              {/* 登录按钮 */}
              <button
                type='submit'
                disabled={
                  !password || loading || (shouldAskUsername && !username)
                }
                className='btn-action inline-flex w-full justify-center py-3 text-sm sm:text-base disabled:cursor-not-allowed disabled:opacity-40'
              >
                {loading ? '登录中...' : '登录'}
              </button>

              {/* 注册链接 */}
              {registrationEnabled && (
                <div className='pt-1 text-center'>
                  <Link
                    href='/register'
                    className='text-sm text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]'
                  >
                    没有账号？立即注册
                  </Link>
                </div>
              )}
            </form>
          )}
        </div>
      </div>

      {/* 版本信息显示 */}
      <footer className='relative z-10'>
        <VersionDisplay />
      </footer>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <LoginPageClient />
    </Suspense>
  );
}
