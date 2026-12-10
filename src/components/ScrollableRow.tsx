import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

interface ScrollableRowProps {
  children: React.ReactNode;
  scrollDistance?: number;
}

export default function ScrollableRow({
  children,
  scrollDistance = 1000,
}: ScrollableRowProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [showLeftScroll, setShowLeftScroll] = useState(false);
  const [showRightScroll, setShowRightScroll] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const showLeftScrollRef = useRef(false);
  const showRightScrollRef = useRef(false);
  const rafRef = useRef<number | null>(null);

  const checkScroll = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    const { scrollWidth, clientWidth, scrollLeft } = container;
    const threshold = 1;
    const canScrollRight = scrollWidth - (scrollLeft + clientWidth) > threshold;
    const canScrollLeft = scrollLeft > threshold;

    if (showRightScrollRef.current !== canScrollRight) {
      showRightScrollRef.current = canScrollRight;
      setShowRightScroll(canScrollRight);
    }

    if (showLeftScrollRef.current !== canScrollLeft) {
      showLeftScrollRef.current = canScrollLeft;
      setShowLeftScroll(canScrollLeft);
    }
  }, []);

  const scheduleCheckScroll = useCallback(() => {
    if (rafRef.current !== null) return;

    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      checkScroll();
    });
  }, [checkScroll]);

  useEffect(() => {
    checkScroll();

    window.addEventListener('resize', scheduleCheckScroll);
    const resizeObserver = new ResizeObserver(scheduleCheckScroll);

    const container = containerRef.current;
    if (container) {
      resizeObserver.observe(container);
    }

    return () => {
      window.removeEventListener('resize', scheduleCheckScroll);
      resizeObserver.disconnect();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [children, checkScroll, scheduleCheckScroll]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const observer = new MutationObserver(scheduleCheckScroll);
    observer.observe(container, { childList: true });

    return () => observer.disconnect();
  }, [scheduleCheckScroll]);

  const handleScrollRightClick = () => {
    containerRef.current?.scrollBy({
      left: scrollDistance,
      behavior: 'smooth',
    });
  };

  const handleScrollLeftClick = () => {
    containerRef.current?.scrollBy({
      left: -scrollDistance,
      behavior: 'smooth',
    });
  };

  return (
    <div
      className='relative'
      onMouseEnter={() => {
        setIsHovered(true);
        checkScroll();
      }}
      onMouseLeave={() => setIsHovered(false)}
    >
      <div
        ref={containerRef}
        className='flex space-x-6 overflow-x-auto scrollbar-hide pt-3 pb-2'
        onScroll={scheduleCheckScroll}
      >
        {children}
      </div>
      {showLeftScroll && (
        <button
          type='button'
          aria-label='向左滚动'
          onClick={handleScrollLeftClick}
          className={`hidden sm:flex absolute left-2 top-1/2 -translate-y-1/2 z-30 h-10 w-10 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--ink-primary)] shadow-lg backdrop-blur-md transition-all duration-200 hover:scale-105 hover:border-[var(--border-strong)] focus-visible:opacity-100 ${
            isHovered ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        >
          <ChevronLeft className='h-5 w-5' aria-hidden='true' />
        </button>
      )}

      {showRightScroll && (
        <button
          type='button'
          aria-label='向右滚动'
          onClick={handleScrollRightClick}
          className={`hidden sm:flex absolute right-2 top-1/2 -translate-y-1/2 z-30 h-10 w-10 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--ink-primary)] shadow-lg backdrop-blur-md transition-all duration-200 hover:scale-105 hover:border-[var(--border-strong)] focus-visible:opacity-100 ${
            isHovered ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        >
          <ChevronRight className='h-5 w-5' aria-hidden='true' />
        </button>
      )}
    </div>
  );
}
