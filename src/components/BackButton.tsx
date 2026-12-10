import { ChevronLeft } from 'lucide-react';

export function BackButton() {
  return (
    <button
      type='button'
      onClick={() => window.history.back()}
      className='-ml-2 inline-flex h-9 w-9 items-center justify-center rounded-full text-[var(--ink-primary)] transition-colors hover:bg-white/[0.08] active:bg-white/[0.14]'
      aria-label='返回'
    >
      <ChevronLeft className='h-6 w-6' aria-hidden='true' />
    </button>
  );
}
