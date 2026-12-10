export default function Loading() {
  return (
    <div
      aria-busy='true'
      aria-label='页面加载中'
      className='w-full min-h-dvh pt-[calc(3rem+env(safe-area-inset-top))] md:pt-[4.5rem]'
    >
      <div className='mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8'>
        <div className='h-8 w-44 animate-pulse rounded-lg bg-white/[0.06]' />
        <div className='mt-6 grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6'>
          {Array.from({ length: 12 }).map((_, index) => (
            <div
              key={index}
              className='aspect-[2/3] animate-pulse rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]'
            />
          ))}
        </div>
      </div>
    </div>
  );
}
