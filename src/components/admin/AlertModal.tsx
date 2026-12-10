/* eslint-disable @typescript-eslint/no-explicit-any, no-console */

'use client';

import { AlertCircle, AlertTriangle, CheckCircle, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { buttonStyles } from './styles';
import type { AlertModalProps } from './types';

// 通用弹窗组件
export const AlertModal = ({
  isOpen,
  onClose,
  type,
  title,
  message,
  timer,
  showConfirm = false,
  onConfirm,
  confirmText = '确定',
  cancelText = '取消',
}: AlertModalProps) => {
  const [isVisible, setIsVisible] = useState(false);
  const [mounted, setMounted] = useState(false);

  // 确保组件已挂载到客户端
  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (isOpen) {
      setIsVisible(true);
      if (timer) {
        const timeoutId = setTimeout(() => {
          onClose();
        }, timer);
        return () => clearTimeout(timeoutId);
      }
    } else {
      setIsVisible(false);
    }
  }, [isOpen, timer, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: { key: string }) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // 未挂载或未打开时不渲染
  if (!mounted || !isOpen) return null;

  const getIcon = () => {
    switch (type) {
      case 'success':
        return <CheckCircle className='w-8 h-8 text-emerald-400' />;
      case 'error':
        return <AlertCircle className='w-8 h-8 text-red-400' />;
      case 'warning':
        return <AlertTriangle className='w-8 h-8 text-amber-400' />;
      default:
        return null;
    }
  };

  const getBorderColor = () => {
    switch (type) {
      case 'success':
        return 'border-emerald-500/30';
      case 'error':
        return 'border-red-500/30';
      case 'warning':
        return 'border-amber-500/30';
      default:
        return 'border-[var(--border-strong)]';
    }
  };

  return createPortal(
    <div
      className={`fixed inset-0 bg-black/65 backdrop-blur-sm z-50 flex items-center justify-center p-4 transition-opacity duration-200 ${
        isVisible ? 'opacity-100' : 'opacity-0'
      }`}
      onClick={onClose}
    >
      <div
        role='dialog'
        aria-modal='true'
        aria-label={title || '提示'}
        className={`relative bg-[var(--bg-elevated)] backdrop-blur-xl rounded-2xl shadow-[0_24px_64px_rgba(0,0,0,0.6)] max-w-sm w-full border ${getBorderColor()} transition-all duration-200 ${
          isVisible ? 'scale-100' : 'scale-95'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type='button'
          onClick={onClose}
          aria-label='关闭'
          className='absolute top-3 right-3 rounded-lg p-1.5 text-[var(--ink-secondary)] hover:bg-white/[0.08] hover:text-[var(--ink-primary)] transition-colors'
        >
          <X className='w-4 h-4' />
        </button>

        <div className='p-6 text-center'>
          <div className='flex justify-center mb-4'>{getIcon()}</div>

          <h3 className='text-lg font-semibold text-[var(--ink-primary)] mb-2'>
            {title}
          </h3>

          {message && (
            <p className='text-sm text-[var(--ink-secondary)] mb-4'>
              {message}
            </p>
          )}

          {showConfirm ? (
            onConfirm ? (
              <div className='flex items-center justify-center gap-3'>
                <button
                  type='button'
                  onClick={onClose}
                  className={`px-4 py-2 text-sm font-medium ${buttonStyles.secondary}`}
                >
                  {cancelText}
                </button>
                <button
                  type='button'
                  onClick={() => {
                    onConfirm();
                    onClose();
                  }}
                  className={`px-4 py-2 text-sm font-medium ${buttonStyles.primary}`}
                >
                  {confirmText}
                </button>
              </div>
            ) : (
              <button
                type='button'
                onClick={onClose}
                className={`px-4 py-2 text-sm font-medium ${buttonStyles.primary}`}
              >
                {confirmText}
              </button>
            )
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
};

// 弹窗状态管理
export const useAlertModal = () => {
  const [alertModal, setAlertModal] = useState<{
    isOpen: boolean;
    type: 'success' | 'error' | 'warning';
    title: string;
    message?: string;
    timer?: number;
    showConfirm?: boolean;
    onConfirm?: () => void;
    confirmText?: string;
    cancelText?: string;
  }>({
    isOpen: false,
    type: 'success',
    title: '',
  });

  const showAlert = (config: Omit<typeof alertModal, 'isOpen'>) => {
    setAlertModal({ ...config, isOpen: true });
  };

  const hideAlert = () => {
    setAlertModal((prev) => ({ ...prev, isOpen: false }));
  };

  return { alertModal, showAlert, hideAlert };
};

// 统一弹窗方法
export const showError = (
  message: string,
  showAlert?: (config: any) => void,
) => {
  if (showAlert) {
    showAlert({ type: 'error', title: '错误', message, showConfirm: true });
  } else {
    console.error(message);
  }
};

export const showSuccess = (
  message: string,
  showAlert?: (config: any) => void,
) => {
  if (showAlert) {
    showAlert({ type: 'success', title: '成功', message, timer: 2000 });
  } else {
    console.log(message);
  }
};
