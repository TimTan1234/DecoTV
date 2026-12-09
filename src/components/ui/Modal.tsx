'use client';

import { X } from 'lucide-react';
import React, { useEffect, useId, useRef } from 'react';

type ModalBaseProps = {
  open: boolean;
  onClose: () => void;
  variant?: 'center' | 'sheet';
  closeOnBackdrop?: boolean;
  showCloseButton?: boolean;
  className?: string;
  contentClassName?: string;
  children: React.ReactNode;
};

export type ModalProps =
  | (ModalBaseProps & { title: React.ReactNode; ariaLabel?: string })
  | (ModalBaseProps & { title?: undefined; ariaLabel: string });

type DialogElement = React.ComponentRef<'dialog'>;

function isOutsideDialog(
  event: { clientX: number; clientY: number },
  dialog: DialogElement,
): boolean {
  const rect = dialog.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

export function Modal({
  open,
  onClose,
  title,
  ariaLabel,
  variant = 'center',
  closeOnBackdrop = true,
  showCloseButton = true,
  className = '',
  contentClassName = '',
  children,
}: ModalProps) {
  const dialogRef = useRef<DialogElement>(null);
  const onCloseRef = useRef(onClose);
  const closingProgrammaticallyRef = useRef(false);
  const titleId = useId();

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      closingProgrammaticallyRef.current = false;
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      closingProgrammaticallyRef.current = true;
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = '';
      if (closingProgrammaticallyRef.current) {
        closingProgrammaticallyRef.current = false;
        return;
      }
      onCloseRef.current();
    };

    dialog.addEventListener('close', handleClose);
    return () => {
      dialog.removeEventListener('close', handleClose);
    };
  }, []);

  // Safari 等暂不支持 closedby="any" 时的点击遮罩关闭回退
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !closeOnBackdrop) return;
    if (typeof window !== 'undefined' && 'closedBy' in dialog) {
      return;
    }

    let pressedOutside = false;

    const handlePointerDown = (event: MouseEvent) => {
      if (event.target === dialog) {
        pressedOutside = isOutsideDialog(event, dialog);
      } else {
        pressedOutside = false;
      }
    };

    const handlePointerUp = (event: MouseEvent) => {
      if (
        pressedOutside &&
        event.target === dialog &&
        isOutsideDialog(event, dialog)
      ) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener('pointerdown', handlePointerDown);
    dialog.addEventListener('pointerup', handlePointerUp);

    return () => {
      dialog.removeEventListener('pointerdown', handlePointerDown);
      dialog.removeEventListener('pointerup', handlePointerUp);
    };
  }, [closeOnBackdrop]);

  const dialogAttributes: Record<string, string> = {
    closedby: closeOnBackdrop ? 'any' : 'closerequest',
  };

  return (
    <dialog
      ref={dialogRef}
      data-variant={variant}
      aria-labelledby={title ? titleId : undefined}
      aria-label={!title ? ariaLabel : undefined}
      className={`deco-modal ${className}`.trim()}
      {...dialogAttributes}
    >
      {(title || showCloseButton) && (
        <div className='flex items-center justify-between gap-4 border-b border-[var(--border-subtle)] px-5 py-4'>
          {title ? (
            <h2
              id={titleId}
              className='text-base font-semibold tracking-tight text-[var(--ink-primary)]'
            >
              {title}
            </h2>
          ) : (
            <span />
          )}
          {showCloseButton && (
            <button
              type='button'
              onClick={() => dialogRef.current?.close()}
              aria-label='关闭'
              className='inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--ink-secondary)] transition-colors hover:bg-white/10 hover:text-[var(--ink-primary)]'
            >
              <X className='h-4 w-4' aria-hidden='true' />
            </button>
          )}
        </div>
      )}
      <div
        className={`flex-1 overflow-y-auto px-5 py-4 ${contentClassName}`.trim()}
      >
        {children}
      </div>
    </dialog>
  );
}

export default Modal;
