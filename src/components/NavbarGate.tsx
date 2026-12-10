'use client';

import { usePathname } from 'next/navigation';
import React, { useEffect, useState } from 'react';

import { getAuthInfoFromBrowserCookie } from '@/lib/auth';

export default function NavbarGate({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const isWarningPage = pathname === '/warning';
  const isAuthPage =
    pathname === '/login' || pathname === '/register' || isWarningPage;
  const [authChecked, setAuthChecked] = useState(false);
  const [hasAuth, setHasAuth] = useState(false);

  useEffect(() => {
    if (!isAuthPage || isWarningPage) return;
    setHasAuth(Boolean(getAuthInfoFromBrowserCookie()));
    setAuthChecked(true);
  }, [isAuthPage, isWarningPage]);

  // 警告页始终隐藏顶栏；登录/注册页未登录时隐藏顶栏，避免闪烁
  if (isWarningPage || (isAuthPage && (!authChecked || !hasAuth))) {
    return null;
  }

  return <>{children}</>;
}
