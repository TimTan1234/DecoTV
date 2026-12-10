'use client';

import { motion } from 'motion/react';
import { usePathname } from 'next/navigation';
import React, { useEffect, useState } from 'react';

import { INFUSE_FADE_TRANSITION, INFUSE_SPRING } from '@/lib/motion';

const PRIMARY_TAB_ROUTES = new Set(['/', '/douban', '/source-browser', '/me']);
const SECONDARY_ROUTES = [
  '/detail',
  '/play',
  '/search',
  '/login',
  '/register',
  '/warning',
];

const POPSTATE_WINDOW_MS = 500;

let hasNavigated = false;
let lastPopTimestamp = 0;
let popstateListenerAttached = false;

function handlePopState() {
  lastPopTimestamp = Date.now();
}

function isSecondaryRoute(pathname: string): boolean {
  return SECONDARY_ROUTES.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`),
  );
}

export function PageTransition({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || '/';

  const [navState] = useState(() => {
    const animate = hasNavigated;
    const isPop =
      lastPopTimestamp > 0 &&
      Date.now() - lastPopTimestamp < POPSTATE_WINDOW_MS;
    const isMobile =
      typeof window !== 'undefined' &&
      window.matchMedia('(max-width: 767px)').matches;
    return { animate, isPop, isMobile };
  });

  const [settled, setSettled] = useState(false);

  useEffect(() => {
    hasNavigated = true;
    lastPopTimestamp = 0;

    if (!popstateListenerAttached && typeof window !== 'undefined') {
      window.addEventListener('popstate', handlePopState);
      popstateListenerAttached = true;
    }
  }, []);

  if (pathname.startsWith('/admin') || !navState.animate) {
    return <>{children}</>;
  }

  const isPrimaryTab = PRIMARY_TAB_ROUTES.has(pathname);
  const isSecondary = !isPrimaryTab && isSecondaryRoute(pathname);

  const initial = isSecondary
    ? navState.isMobile
      ? { x: navState.isPop ? -48 : 72, opacity: 0.25 }
      : { x: navState.isPop ? -20 : 32, opacity: 0 }
    : { opacity: 0.35 };

  const animate = isSecondary ? { x: 0, opacity: 1 } : { opacity: 1 };
  const transition = isSecondary ? INFUSE_SPRING : INFUSE_FADE_TRANSITION;

  return (
    <motion.div
      className='overflow-x-clip'
      initial={initial}
      animate={animate}
      transition={transition}
      style={settled ? { transform: 'none' } : undefined}
      transformTemplate={(_, generated) => (settled ? 'none' : generated)}
      onAnimationComplete={() => setSettled(true)}
    >
      {children}
    </motion.div>
  );
}

export default PageTransition;
