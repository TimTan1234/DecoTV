'use client';

import { useEffect, useState } from 'react';

import { CURRENT_VERSION } from '@/lib/version';
import {
  checkForUpdates,
  UpdateStatus,
  VersionCheckResult,
} from '@/lib/version_check';

const DEFAULT_REPO_URL = 'https://github.com/Decohererk/DecoTV';

function StatusIndicator({ status }: { status: UpdateStatus }) {
  const getIndicatorStyle = () => {
    switch (status) {
      case UpdateStatus.NO_UPDATE:
        return {
          bgColor: 'bg-emerald-400',
          pulseColor: 'bg-emerald-400',
        };
      case UpdateStatus.HAS_UPDATE:
        return {
          bgColor: 'bg-amber-400',
          pulseColor: 'bg-amber-400',
        };
      case UpdateStatus.FETCH_FAILED:
        return {
          bgColor: 'bg-red-400',
          pulseColor: 'bg-red-400',
        };
      case UpdateStatus.CHECKING:
      default:
        return {
          bgColor: 'bg-[var(--ink-secondary)]',
          pulseColor: 'bg-[var(--ink-secondary)]',
        };
    }
  };

  const style = getIndicatorStyle();

  return (
    <span className='relative flex h-2 w-2 shrink-0' aria-hidden='true'>
      {status !== UpdateStatus.CHECKING && (
        <span
          className={`animate-ping absolute inline-flex h-full w-full rounded-full ${style.pulseColor} opacity-60`}
        />
      )}
      <span
        className={`relative inline-flex h-2 w-2 rounded-full ${style.bgColor}`}
      />
    </span>
  );
}

export function VersionDisplay() {
  const [checkResult, setCheckResult] = useState<VersionCheckResult | null>(
    null,
  );
  const [status, setStatus] = useState<UpdateStatus>(UpdateStatus.CHECKING);

  useEffect(() => {
    let active = true;
    const doCheck = async () => {
      try {
        const result = await checkForUpdates();
        if (!active) return;
        setCheckResult(result);
        setStatus(result.status);
      } catch {
        if (!active) return;
        setStatus(UpdateStatus.FETCH_FAILED);
      }
    };

    doCheck();
    return () => {
      active = false;
    };
  }, []);

  const getStatusText = () => {
    switch (status) {
      case UpdateStatus.NO_UPDATE:
        return '当前为最新版本';
      case UpdateStatus.HAS_UPDATE:
        return '有新版本可用';
      case UpdateStatus.FETCH_FAILED:
        return '检测失败';
      case UpdateStatus.CHECKING:
      default:
        return '检测中...';
    }
  };

  const getStatusTextColor = () => {
    switch (status) {
      case UpdateStatus.NO_UPDATE:
        return 'text-emerald-400';
      case UpdateStatus.HAS_UPDATE:
        return 'text-amber-400';
      case UpdateStatus.FETCH_FAILED:
        return 'text-red-400';
      default:
        return 'text-[var(--ink-secondary)]';
    }
  };

  const repoUrl =
    (process.env.NEXT_PUBLIC_REPO_URL as string) ||
    (process.env.NEXT_PUBLIC_UPDATE_REPO
      ? `https://github.com/${process.env.NEXT_PUBLIC_UPDATE_REPO}`
      : DEFAULT_REPO_URL);

  const title = checkResult?.formattedLocalTime
    ? `本地版本: ${checkResult.formattedLocalTime}${
        checkResult?.formattedRemoteTime
          ? `\n远程版本: ${checkResult.formattedRemoteTime}`
          : ''
      }`
    : '点击查看仓库';

  return (
    <a
      href={repoUrl}
      target='_blank'
      rel='noopener noreferrer'
      title={title}
      className='inline-flex min-h-[36px] items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]'
    >
      <StatusIndicator status={status} />
      <span className='font-mono font-medium'>v{CURRENT_VERSION}</span>
      <span className={`font-medium ${getStatusTextColor()}`}>
        {getStatusText()}
      </span>
    </a>
  );
}

export default VersionDisplay;
