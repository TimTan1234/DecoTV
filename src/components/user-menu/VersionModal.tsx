'use client';

import { CheckCircle, Download, ExternalLink, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { changelog } from '@/lib/changelog';
import { CURRENT_VERSION } from '@/lib/version';
import {
  checkForUpdates,
  UpdateStatus,
  VersionCheckResult,
} from '@/lib/version_check';
import { useModalVariant } from '@/hooks/useModalVariant';

import { Modal } from '@/components/ui/Modal';

interface VersionModalProps {
  open: boolean;
  onClose: () => void;
}

const UPDATE_REPO = process.env.NEXT_PUBLIC_UPDATE_REPO || 'Decohererk/DecoTV';
const REPO_URL =
  process.env.NEXT_PUBLIC_REPO_URL || `https://github.com/${UPDATE_REPO}`;

export function VersionModal({ open, onClose }: VersionModalProps) {
  const modalVariant = useModalVariant();
  const [result, setResult] = useState<VersionCheckResult | null>(null);
  const [checking, setChecking] = useState(false);

  const runCheck = useCallback(async () => {
    setChecking(true);
    try {
      const next = await checkForUpdates({ force: true });
      setResult(next);
    } catch {
      setResult(null);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void runCheck();
    }
  }, [open, runCheck]);

  const hasUpdate = result?.status === UpdateStatus.HAS_UPDATE;
  const isLatest = result?.status === UpdateStatus.NO_UPDATE;

  return (
    <Modal
      open={open}
      onClose={onClose}
      variant={modalVariant}
      title='版本信息'
      className='md:w-[min(34rem,calc(100vw-2rem))]'
    >
      <div className='space-y-5'>
        {/* 当前版本与检测按钮 */}
        <div className='flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-white/[0.04] p-4'>
          <div>
            <div className='flex items-center gap-2'>
              <span className='font-mono text-base font-semibold tabular-nums text-[var(--ink-primary)]'>
                v{CURRENT_VERSION}
              </span>
              {hasUpdate && (
                <span className='inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-300'>
                  <Download className='h-3 w-3' aria-hidden='true' />
                  发现更新
                  {result?.remoteVersion ? ` v${result.remoteVersion}` : ''}
                </span>
              )}
              {isLatest && (
                <span className='inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-300'>
                  <CheckCircle className='h-3 w-3' aria-hidden='true' />
                  已是最新
                </span>
              )}
            </div>
            <p className='mt-1 text-xs text-[var(--ink-muted)]'>
              {checking
                ? '正在检查远程版本...'
                : hasUpdate
                  ? '建议拉取最新镜像或代码更新'
                  : '当前运行版本信息'}
            </p>
          </div>

          <button
            type='button'
            onClick={() => void runCheck()}
            disabled={checking}
            className='inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-white/[0.1] disabled:opacity-50'
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`}
              aria-hidden='true'
            />
            <span>检查更新</span>
          </button>
        </div>

        {/* 变更日志 */}
        <div className='space-y-3'>
          <div className='flex items-center justify-between'>
            <h3 className='text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]'>
              更新记录
            </h3>
            <a
              href={REPO_URL}
              target='_blank'
              rel='noopener noreferrer'
              className='inline-flex items-center gap-1 text-xs text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]'
            >
              <span>GitHub 仓库</span>
              <ExternalLink className='h-3 w-3' aria-hidden='true' />
            </a>
          </div>

          <div className='space-y-2.5'>
            {changelog.slice(0, 6).map((entry) => (
              <div
                key={entry.version}
                className='rounded-xl border border-[var(--border-subtle)] bg-white/[0.03] p-3.5'
              >
                <div className='mb-2 flex items-center justify-between gap-2'>
                  <span className='font-mono text-sm font-semibold tabular-nums text-[var(--ink-primary)]'>
                    v{entry.version}
                  </span>
                  <span className='tabular-nums text-xs text-[var(--ink-muted)]'>
                    {entry.date}
                  </span>
                </div>
                <ul className='space-y-1 text-xs leading-relaxed text-[var(--ink-secondary)]'>
                  {[
                    ...(entry.added || []),
                    ...(entry.changed || []),
                    ...(entry.fixed || []),
                  ]
                    .slice(0, 5)
                    .map((item, idx) => (
                      <li key={idx} className='flex gap-2'>
                        <span className='text-[var(--ink-muted)]'>•</span>
                        <span>{item}</span>
                      </li>
                    ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      </div>
    </Modal>
  );
}
