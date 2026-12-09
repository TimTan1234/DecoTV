'use client';

import { AlertCircle, CheckCircle, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';

import { CURRENT_VERSION } from '@/lib/version';
import { checkForUpdates, UpdateStatus } from '@/lib/version_check';

import { useSite } from '@/components/SiteProvider';

// 版本显示组件
function VersionDisplay() {
  const [updateStatus, setUpdateStatus] = useState<{
    status: UpdateStatus;
    currentTimestamp?: string;
    remoteTimestamp?: string;
  } | null>(null);
  const [isChecking, setIsChecking] = useState(true);

  useEffect(() => {
    const checkUpdate = async () => {
      try {
        const status = await checkForUpdates();
        setUpdateStatus(status);
      } catch {
        // do nothing
      } finally {
        setIsChecking(false);
      }
    };

    checkUpdate();
  }, []);

  return (
    <button
      onClick={() =>
        window.open(
          (process.env.NEXT_PUBLIC_REPO_URL as string) ||
            (process.env.NEXT_PUBLIC_UPDATE_REPO
              ? `https://github.com/${process.env.NEXT_PUBLIC_UPDATE_REPO}`
              : '#'),
          '_blank',
        )
      }
      className='absolute bottom-4 left-1/2 transform -translate-x-1/2 flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400 transition-colors cursor-pointer'
    >
      <span className='font-mono'>v{CURRENT_VERSION}</span>
      {!isChecking && updateStatus?.status !== UpdateStatus.FETCH_FAILED && (
        <div
          className={`flex items-center gap-1.5 ${
            updateStatus?.status === UpdateStatus.HAS_UPDATE
              ? 'text-yellow-600 dark:text-yellow-400'
              : updateStatus?.status === UpdateStatus.NO_UPDATE
                ? 'text-purple-500 dark:text-purple-400'
                : ''
          }`}
        >
          {updateStatus?.status === UpdateStatus.HAS_UPDATE && (
            <>
              <AlertCircle className='w-3.5 h-3.5' />
              <span className='font-semibold text-xs'>有新版本</span>
            </>
          )}
          {updateStatus?.status === UpdateStatus.NO_UPDATE && (
            <>
              <CheckCircle className='w-3.5 h-3.5' />
              <span className='font-semibold text-xs'>当前为最新版本</span>
            </>
          )}
        </div>
      )}
    </button>
  );
}

function RegisterPageClient() {
  const router = useRouter();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [captcha, setCaptcha] = useState('');
  const [captchaSvg, setCaptchaSvg] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [captchaLoading, setCaptchaLoading] = useState(false);
  const [registrationEnabled, setRegistrationEnabled] = useState(false);
  const [storageType, setStorageType] = useState('localstorage');

  const { siteName } = useSite();

  // 加载验证码
  const loadCaptcha = async () => {
    try {
      setCaptchaLoading(true);
      const res = await fetch('/api/register?action=captcha');
      if (res.ok) {
        const data = await res.json();
        setCaptchaSvg(data.svg);
        setSessionId(data.sessionId);
        setCaptcha(''); // 清空验证码输入
      } else {
        setError('加载验证码失败');
      }
    } catch {
      setError('网络错误，请稍后重试');
    } finally {
      setCaptchaLoading(false);
    }
  };

  // 检查注册是否启用
  useEffect(() => {
    // 从服务端获取配置
    fetch('/api/server-config')
      .then((res) => res.json())
      .then((data) => {
        const storage = data.StorageType || 'localstorage';
        const enabled = data.EnableRegistration === true;
        setRegistrationEnabled(enabled);
        setStorageType(storage);

        if (enabled && storage !== 'localstorage') {
          loadCaptcha();
        }
      })
      .catch(() => {
        // 失败时使用默认值
        setRegistrationEnabled(false);
        setStorageType('localstorage');
      });
  }, []);

  // 用户名验证提示
  const getUsernameError = (): string | null => {
    if (!username) return null;
    if (username.length < 3) return '用户名至少3个字符';
    if (username.length > 20) return '用户名最多20个字符';
    if (!/^[a-zA-Z0-9_]+$/.test(username)) return '只能包含字母、数字和下划线';
    if (/^\d+$/.test(username)) return '不能全是数字';
    return null;
  };

  // 密码验证提示
  const getPasswordError = (): string | null => {
    if (!password) return null;
    if (password.length < 6) return '密码至少6个字符';
    if (password.length > 50) return '密码最多50个字符';
    if (/^\d+$/.test(password)) return '密码不能全是数字';
    return null;
  };

  // 确认密码验证
  const getConfirmPasswordError = (): string | null => {
    if (!confirmPassword) return null;
    if (password !== confirmPassword) return '两次密码不一致';
    return null;
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    // 前端验证
    const usernameError = getUsernameError();
    const passwordError = getPasswordError();
    const confirmPasswordError = getConfirmPasswordError();

    if (usernameError) {
      setError(usernameError);
      return;
    }
    if (passwordError) {
      setError(passwordError);
      return;
    }
    if (confirmPasswordError) {
      setError(confirmPasswordError);
      return;
    }
    if (!captcha) {
      setError('请输入验证码');
      return;
    }

    try {
      setLoading(true);
      const res = await fetch('/api/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username,
          password,
          confirmPassword,
          captcha,
          sessionId,
        }),
      });

      const data = await res.json();

      if (res.ok) {
        setSuccess(data.message || '注册成功！');
        // 2秒后跳转到登录页
        setTimeout(() => {
          router.push('/login');
        }, 2000);
      } else {
        setError(data.error || '注册失败');
        // 如果是验证码错误，刷新验证码
        if (
          data.error?.includes('验证码') ||
          data.error?.includes('过期') ||
          data.error?.includes('错误次数')
        ) {
          loadCaptcha();
        }
      }
    } catch {
      setError('网络错误，请稍后重试');
    } finally {
      setLoading(false);
    }
  };

  // 如果未启用注册
  if (!registrationEnabled) {
    return (
      <div className='relative min-h-screen flex items-center justify-center px-4 overflow-hidden'>
        <div className='relative z-10 w-full max-w-md rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 sm:p-10 shadow-[0_24px_64px_rgba(0,0,0,0.55)] backdrop-blur-xl text-center'>
          <AlertCircle className='w-14 h-14 mx-auto mb-4 text-amber-400' />
          <h2 className='text-xl font-semibold mb-3 text-[var(--ink-primary)]'>
            注册功能未开启
          </h2>
          <p className='text-sm text-[var(--ink-secondary)] mb-6'>
            管理员未启用用户注册功能，请联系管理员或使用已有账号登录。
          </p>
          <Link
            href='/login'
            className='btn-action inline-flex items-center justify-center px-6 py-2.5 text-sm'
          >
            返回登录
          </Link>
        </div>
        <VersionDisplay />
      </div>
    );
  }

  // 如果存储模式不支持
  if (storageType === 'localstorage') {
    return (
      <div className='relative min-h-screen flex items-center justify-center px-4 overflow-hidden'>
        <div className='relative z-10 w-full max-w-md rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 sm:p-10 shadow-[0_24px_64px_rgba(0,0,0,0.55)] backdrop-blur-xl text-center'>
          <AlertCircle className='w-14 h-14 mx-auto mb-4 text-red-400' />
          <h2 className='text-xl font-semibold mb-3 text-[var(--ink-primary)]'>
            不支持用户注册
          </h2>
          <p className='text-sm text-[var(--ink-secondary)] mb-6'>
            当前存储模式为 LocalStorage，不支持多用户注册。
            <br />
            请联系管理员配置 Redis/Upstash/Kvrocks 存储。
          </p>
          <Link
            href='/login'
            className='btn-action inline-flex items-center justify-center px-6 py-2.5 text-sm'
          >
            返回登录
          </Link>
        </div>
        <VersionDisplay />
      </div>
    );
  }

  return (
    <div className='relative min-h-screen flex items-center justify-center px-4 overflow-hidden'>
      <div className='relative z-10 w-full max-w-md rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 sm:p-10 shadow-[0_24px_64px_rgba(0,0,0,0.55)] backdrop-blur-xl'>
        <div className='text-center mb-6'>
          <h1 className='tracking-tight text-3xl font-semibold mb-1.5 text-[var(--ink-primary)]'>
            {siteName}
          </h1>
          <p className='text-sm text-[var(--ink-secondary)]'>创建新账号</p>
        </div>

        <form onSubmit={handleSubmit} className='space-y-4'>
          {/* 用户名 */}
          <div>
            <label htmlFor='username' className='sr-only'>
              用户名
            </label>
            <input
              id='username'
              type='text'
              autoComplete='username'
              className={`block w-full rounded-xl border bg-white/[0.05] px-4 py-3 text-sm sm:text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors ${
                getUsernameError()
                  ? 'border-red-500/70'
                  : 'border-[var(--border-subtle)] hover:border-[var(--border-strong)] focus:border-[var(--border-strong)]'
              }`}
              placeholder='用户名 (3-20字符)'
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
            {getUsernameError() && (
              <p className='mt-1 text-xs text-red-400 pl-1'>
                {getUsernameError()}
              </p>
            )}
          </div>

          {/* 密码 */}
          <div>
            <label htmlFor='password' className='sr-only'>
              密码
            </label>
            <input
              id='password'
              type='password'
              autoComplete='new-password'
              className={`block w-full rounded-xl border bg-white/[0.05] px-4 py-3 text-sm sm:text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors ${
                getPasswordError()
                  ? 'border-red-500/70'
                  : 'border-[var(--border-subtle)] hover:border-[var(--border-strong)] focus:border-[var(--border-strong)]'
              }`}
              placeholder='密码 (至少6位)'
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            {getPasswordError() && (
              <p className='mt-1 text-xs text-red-400 pl-1'>
                {getPasswordError()}
              </p>
            )}
          </div>

          {/* 确认密码 */}
          <div>
            <label htmlFor='confirmPassword' className='sr-only'>
              确认密码
            </label>
            <input
              id='confirmPassword'
              type='password'
              autoComplete='new-password'
              className={`block w-full rounded-xl border bg-white/[0.05] px-4 py-3 text-sm sm:text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors ${
                getConfirmPasswordError()
                  ? 'border-red-500/70'
                  : 'border-[var(--border-subtle)] hover:border-[var(--border-strong)] focus:border-[var(--border-strong)]'
              }`}
              placeholder='确认密码'
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
            {getConfirmPasswordError() && (
              <p className='mt-1 text-xs text-red-400 pl-1'>
                {getConfirmPasswordError()}
              </p>
            )}
          </div>

          {/* 验证码 */}
          <div>
            <label htmlFor='captcha' className='sr-only'>
              验证码
            </label>
            <div className='flex items-stretch gap-2'>
              <input
                id='captcha'
                type='text'
                autoComplete='off'
                className='block w-full min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-white/[0.05] px-4 py-3 text-sm sm:text-base uppercase text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors hover:border-[var(--border-strong)] focus:border-[var(--border-strong)]'
                placeholder='验证码'
                value={captcha}
                onChange={(e) => setCaptcha(e.target.value.toUpperCase())}
                maxLength={4}
              />
              {/* 验证码图片 */}
              <div className='relative shrink-0'>
                {captchaLoading ? (
                  <div className='w-25 sm:w-30 h-full min-h-11.5 rounded-xl border border-[var(--border-subtle)] bg-white/[0.05] flex items-center justify-center'>
                    <RefreshCw className='w-5 h-5 animate-spin text-[var(--ink-muted)]' />
                  </div>
                ) : (
                  <div
                    className='w-25 sm:w-30 h-full min-h-11.5 rounded-xl border border-[var(--border-subtle)] overflow-hidden cursor-pointer hover:opacity-85 transition-opacity bg-white/[0.08] flex items-center justify-center'
                    onClick={loadCaptcha}
                    dangerouslySetInnerHTML={{ __html: captchaSvg }}
                  />
                )}
              </div>
            </div>
          </div>

          {/* 错误提示 */}
          {error && (
            <div className='rounded-xl border border-red-500/30 bg-red-500/10 p-3'>
              <p className='text-sm text-red-300 text-center'>{error}</p>
            </div>
          )}

          {/* 成功提示 */}
          {success && (
            <div className='rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3'>
              <p className='text-sm text-emerald-300 text-center'>{success}</p>
            </div>
          )}

          {/* 注册按钮 */}
          <button
            type='submit'
            disabled={
              !username ||
              !password ||
              !confirmPassword ||
              !captcha ||
              loading ||
              !!getUsernameError() ||
              !!getPasswordError() ||
              !!getConfirmPasswordError()
            }
            className='btn-action inline-flex w-full justify-center py-3 text-sm sm:text-base disabled:cursor-not-allowed disabled:opacity-40'
          >
            {loading ? '注册中...' : '立即注册'}
          </button>

          {/* 登录链接 */}
          <div className='text-center pt-1'>
            <Link
              href='/login'
              className='text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]'
            >
              已有账号？
              <span className='underline decoration-1 underline-offset-4'>
                立即登录
              </span>
            </Link>
          </div>
        </form>
      </div>

      {/* 版本信息显示 */}
      <VersionDisplay />
    </div>
  );
}

export default function RegisterPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <RegisterPageClient />
    </Suspense>
  );
}
