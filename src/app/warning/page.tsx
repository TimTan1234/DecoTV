import { Metadata } from 'next';

export const metadata: Metadata = {
  title: '安全警告 - DecoTV',
  description: '站点安全配置警告',
};

export default function WarningPage() {
  return (
    <main className='bg-ambient min-h-dvh flex flex-col items-center justify-center px-4 py-6'>
      <div className='w-full max-w-2xl rounded-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 sm:p-8 shadow-[0_24px_64px_rgba(0,0,0,0.55)] backdrop-blur-xl'>
        {/* 警告图标 */}
        <div className='flex justify-center mb-5'>
          <div className='flex h-16 w-16 sm:h-18 sm:w-18 items-center justify-center rounded-full border border-red-500/25 bg-red-500/10'>
            <svg
              className='h-8 w-8 sm:h-9 sm:w-9 text-red-400'
              fill='none'
              stroke='currentColor'
              viewBox='0 0 24 24'
              aria-hidden='true'
            >
              <path
                strokeLinecap='round'
                strokeLinejoin='round'
                strokeWidth={2}
                d='M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L3.732 16.5c-.77.833.192 2.5 1.732 2.5z'
              />
            </svg>
          </div>
        </div>

        {/* 标题 */}
        <div className='text-center mb-6 sm:mb-8'>
          <h1 className='text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink-primary)] mb-2'>
            安全合规配置警告
          </h1>
          <div className='mx-auto h-0.5 w-14 rounded-full bg-red-400/70' />
        </div>

        {/* 警告内容 */}
        <div className='space-y-5 text-[var(--ink-secondary)]'>
          <div className='rounded-2xl border border-red-500/25 bg-red-500/10 p-4'>
            <p className='mb-1.5 text-base font-semibold text-red-300'>
              安全风险提示
            </p>
            <p className='text-sm leading-relaxed text-red-200/90'>
              检测到您的站点未配置访问控制，存在潜在的安全风险和法律合规问题。
            </p>
          </div>

          <div className='space-y-3'>
            <h2 className='text-base sm:text-lg font-semibold text-[var(--ink-primary)]'>
              主要风险
            </h2>
            <ul className='space-y-2 text-sm sm:text-base text-[var(--ink-secondary)]'>
              <li className='flex items-start gap-2'>
                <span className='mt-0.5 text-red-400'>•</span>
                <span>未经授权的访问可能导致内容被恶意传播</span>
              </li>
              <li className='flex items-start gap-2'>
                <span className='mt-0.5 text-red-400'>•</span>
                <span>服务器资源可能被滥用，影响正常服务</span>
              </li>
              <li className='flex items-start gap-2'>
                <span className='mt-0.5 text-red-400'>•</span>
                <span>可能收到相关权利方的法律通知</span>
              </li>
              <li className='flex items-start gap-2'>
                <span className='mt-0.5 text-red-400'>•</span>
                <span>服务提供商可能因合规问题终止服务</span>
              </li>
            </ul>
          </div>

          <div className='rounded-2xl border border-amber-500/25 bg-amber-500/10 p-4'>
            <h3 className='mb-1.5 text-base font-semibold text-amber-300'>
              安全配置建议
            </h3>
            <p className='text-sm leading-relaxed text-amber-200/90'>
              请立即配置{' '}
              <code className='rounded bg-amber-400/15 px-1.5 py-0.5 font-mono text-xs text-amber-200'>
                PASSWORD
              </code>{' '}
              环境变量以启用访问控制。
            </p>
          </div>
        </div>

        {/* 底部说明 */}
        <div className='mt-6 sm:mt-8 border-t border-[var(--border-subtle)] pt-4 sm:pt-5 text-center text-xs sm:text-sm text-[var(--ink-secondary)]'>
          <p>为确保系统安全性和合规性，请及时完成安全配置</p>
        </div>
      </div>
    </main>
  );
}
