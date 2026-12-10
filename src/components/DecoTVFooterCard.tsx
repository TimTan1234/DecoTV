'use client';

import { CURRENT_VERSION } from '@/lib/version';

import { useSite } from './SiteProvider';

interface DecoTVFooterCardProps {
  onOpenAnnouncement?: () => void;
}

const DecoTVFooterCard = ({ onOpenAnnouncement }: DecoTVFooterCardProps) => {
  const { siteName } = useSite();
  const displayName = siteName || 'DecoTV';

  return (
    <footer className='mt-8 border-t border-[var(--border-subtle)] pt-5 pb-4'>
      <div className='flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-[var(--ink-muted)]'>
        <div className='flex items-center gap-2.5'>
          <span className='font-medium text-[var(--ink-secondary)]'>
            {displayName}
          </span>
          <span aria-hidden='true' className='text-white/20'>
            ·
          </span>
          <span className='font-mono tabular-nums'>v{CURRENT_VERSION}</span>
          {onOpenAnnouncement && (
            <>
              <span aria-hidden='true' className='text-white/20'>
                ·
              </span>
              <button
                type='button'
                onClick={onOpenAnnouncement}
                className='inline-flex min-h-[32px] items-center px-1 py-1.5 text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]'
              >
                公告
              </button>
            </>
          )}
        </div>
        <p className='text-[var(--ink-muted)]'>
          © {new Date().getFullYear()} {displayName} · 仅供学习与个人使用
        </p>
      </div>
    </footer>
  );
};

export default DecoTVFooterCard;
