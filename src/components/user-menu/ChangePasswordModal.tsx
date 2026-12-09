'use client';

import { FormEvent, useEffect, useState } from 'react';

import { useModalVariant } from '@/hooks/useModalVariant';

import { Modal } from '@/components/ui/Modal';

interface ChangePasswordModalProps {
  open: boolean;
  onClose: () => void;
  onSuccessLogout: () => Promise<void>;
}

export function ChangePasswordModal({
  open,
  onClose,
  onSuccessLogout,
}: ChangePasswordModalProps) {
  const modalVariant = useModalVariant();
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setNewPassword('');
      setConfirmPassword('');
      setError('');
    }
  }, [open]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');

    if (!newPassword) {
      setError('新密码不得为空');
      return;
    }

    if (newPassword !== confirmPassword) {
      setError('两次输入的密码不一致');
      return;
    }

    setLoading(true);
    try {
      const response = await fetch('/api/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPassword }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error || '修改密码失败');
        return;
      }

      onClose();
      await onSuccessLogout();
    } catch {
      setError('网络错误，请稍后重试');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      variant={modalVariant}
      title='修改密码'
      className='md:w-[min(26rem,calc(100vw-2rem))]'
    >
      <form onSubmit={handleSubmit} className='space-y-4'>
        <div>
          <label
            htmlFor='change-password-new'
            className='mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]'
          >
            新密码
          </label>
          <input
            id='change-password-new'
            type='password'
            autoComplete='new-password'
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            disabled={loading}
            placeholder='请输入新密码'
            className='w-full rounded-xl border border-[var(--border-subtle)] bg-white/[0.05] px-3.5 py-2.5 text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] hover:border-[var(--border-strong)] disabled:opacity-50'
          />
        </div>

        <div>
          <label
            htmlFor='change-password-confirm'
            className='mb-1.5 block text-xs font-medium text-[var(--ink-secondary)]'
          >
            确认密码
          </label>
          <input
            id='change-password-confirm'
            type='password'
            autoComplete='new-password'
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            disabled={loading}
            placeholder='请再次输入新密码'
            className='w-full rounded-xl border border-[var(--border-subtle)] bg-white/[0.05] px-3.5 py-2.5 text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] hover:border-[var(--border-strong)] disabled:opacity-50'
          />
        </div>

        {error && (
          <div className='rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-300'>
            {error}
          </div>
        )}

        <div className='flex gap-2.5 pt-2'>
          <button
            type='button'
            onClick={onClose}
            disabled={loading}
            className='flex-1 rounded-full border border-[var(--border-subtle)] bg-white/[0.05] px-4 py-2.5 text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-50'
          >
            取消
          </button>
          <button
            type='submit'
            disabled={loading || !newPassword || !confirmPassword}
            className='btn-action flex-1 px-4 py-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-40'
          >
            {loading ? '修改中...' : '确认修改'}
          </button>
        </div>

        <p className='border-t border-[var(--border-subtle)] pt-3 text-center text-xs text-[var(--ink-muted)]'>
          修改密码后需要重新登录
        </p>
      </form>
    </Modal>
  );
}
