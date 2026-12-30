import type { Metadata, Viewport } from 'next';
import { Inter } from 'next/font/google';
import NextTopLoader from 'nextjs-toploader';
import React, { cache, Suspense } from 'react';

import './globals.css';

import { buildAdFilterConfigFromEnv } from '@/lib/ad-filter';
import { getAuthMode, isPublicAdminAllowed } from '@/lib/auth-mode';
import { getConfig } from '@/lib/config';
import { isClientDirectConfigured } from '@/lib/player/direct-manifest';
import { tvboxFirstEnabled } from '@/lib/tvbox/search-mode';

import { GlobalCacheProvider } from '@/contexts/GlobalCacheContext';

import { GlobalErrorIndicator } from '../components/GlobalErrorIndicator';
import { MotionProvider } from '../components/MotionProvider';
import NavbarGate from '../components/NavbarGate';
import ServiceWorkerRegister from '../components/ServiceWorkerRegister';
import { SiteProvider } from '../components/SiteProvider';
import TopNavbar, { TopNavbarSkeleton } from '../components/TopNavbar';

const inter = Inter({ subsets: ['latin'] });
export const dynamic = 'force-dynamic';

const getRequestConfig = cache(async () => getConfig());

// 动态生成 metadata，支持配置更新后的标题变化
export async function generateMetadata(): Promise<Metadata> {
  const storageType = process.env.NEXT_PUBLIC_STORAGE_TYPE || 'localstorage';
  let siteName = process.env.NEXT_PUBLIC_SITE_NAME || 'DecoTV';
  if (storageType !== 'localstorage') {
    const config = await getRequestConfig();
    siteName = config.SiteConfig.SiteName;
  }

  return {
    title: siteName,
    description: '影视聚合',
    appleWebApp: {
      capable: true,
      title: siteName,
      statusBarStyle: 'black',
    },
  };
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  interactiveWidget: 'resizes-content',
  themeColor: '#0b0c0f',
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const storageType = process.env.NEXT_PUBLIC_STORAGE_TYPE || 'localstorage';

  let siteName = process.env.NEXT_PUBLIC_SITE_NAME || 'DecoTV';
  let announcement =
    process.env.ANNOUNCEMENT ||
    '本网站仅提供影视信息搜索服务，所有内容均来自第三方网站。本站不存储任何视频资源，不对任何内容的准确性、合法性、完整性负责。';

  let doubanProxyType = process.env.NEXT_PUBLIC_DOUBAN_PROXY_TYPE || 'auto';
  let doubanProxy = process.env.NEXT_PUBLIC_DOUBAN_PROXY || '';
  let doubanImageProxyType =
    process.env.NEXT_PUBLIC_DOUBAN_IMAGE_PROXY_TYPE || 'auto';
  let doubanImageProxy = process.env.NEXT_PUBLIC_DOUBAN_IMAGE_PROXY || '';
  let disableYellowFilter =
    process.env.NEXT_PUBLIC_DISABLE_YELLOW_FILTER === 'true';
  let fluidSearch = process.env.NEXT_PUBLIC_FLUID_SEARCH !== 'false';
  let searchResultLoadMode =
    process.env.NEXT_PUBLIC_SEARCH_RESULT_LOAD_MODE === 'pagination'
      ? 'pagination'
      : 'infinite';
  let customCategories = [] as {
    name: string;
    type: 'movie' | 'tv';
    query: string;
  }[];
  if (storageType !== 'localstorage') {
    const config = await getRequestConfig();
    siteName = config.SiteConfig.SiteName;
    announcement = config.SiteConfig.Announcement;

    doubanProxyType = config.SiteConfig.DoubanProxyType;
    doubanProxy = config.SiteConfig.DoubanProxy;
    doubanImageProxyType = config.SiteConfig.DoubanImageProxyType;
    doubanImageProxy = config.SiteConfig.DoubanImageProxy;
    disableYellowFilter = config.SiteConfig.DisableYellowFilter;
    customCategories = config.CustomCategories.filter(
      (category) => !category.disabled,
    ).map((category) => ({
      name: category.name || '',
      type: category.type,
      query: category.query,
    }));
    fluidSearch = config.SiteConfig.FluidSearch;
    searchResultLoadMode =
      config.SiteConfig.SearchResultLoadMode === 'pagination'
        ? 'pagination'
        : 'infinite';
  }

  // 将运行时配置注入到全局 window 对象，供客户端在运行时读取
  const runtimeConfig = {
    STORAGE_TYPE: process.env.NEXT_PUBLIC_STORAGE_TYPE || 'localstorage',
    DOUBAN_PROXY_TYPE: doubanProxyType,
    DOUBAN_PROXY: doubanProxy,
    DOUBAN_IMAGE_PROXY_TYPE: doubanImageProxyType,
    DOUBAN_IMAGE_PROXY: doubanImageProxy,
    DISABLE_YELLOW_FILTER: disableYellowFilter,
    CUSTOM_CATEGORIES: customCategories,
    FLUID_SEARCH: fluidSearch,
    SEARCH_RESULT_LOAD_MODE: searchResultLoadMode,
    AUTH_MODE: getAuthMode(),
    PUBLIC_ALLOW_ADMIN: isPublicAdminAllowed(),
    // 浏览器直连 m3u8 并在本地去广告（M3U8_CLIENT_DIRECT=false 恢复全部走服务器）
    M3U8_CLIENT_DIRECT: isClientDirectConfigured(),
    TVBOX_FIRST: tvboxFirstEnabled(),
    AD_FILTER_CONFIG: buildAdFilterConfigFromEnv(),
  };

  return (
    <html lang='zh-CN' className='dark' suppressHydrationWarning>
      <head>
        {/* 站点在 Cloudflare Access 后面，manifest 请求必须带 cookie，否则会被 302 到登录页 */}
        <link
          rel='manifest'
          href='/manifest.json'
          crossOrigin='use-credentials'
        />
        <link rel='apple-touch-icon' href='/icons/icon-192x192.png' />
        {/* 将配置序列化后直接写入脚本，浏览器端可通过 window.RUNTIME_CONFIG 获取 */}
        <script
          dangerouslySetInnerHTML={{
            __html: `window.RUNTIME_CONFIG = ${JSON.stringify(runtimeConfig)};`,
          }}
        />
      </head>
      <body
        className={`${inter.className} min-h-screen bg-[var(--bg-canvas)] text-[var(--ink-primary)] bg-ambient`}
      >
        {/* 顶部进度条：点击链接瞬间显示，消除"死机感" */}
        <NextTopLoader
          color='#7dd3fc'
          initialPosition={0.08}
          crawlSpeed={200}
          height={3}
          crawl={true}
          showSpinner={false}
          easing='ease'
          speed={200}
          shadow='0 0 10px #7dd3fc,0 0 5px #7dd3fc'
        />
        <GlobalCacheProvider>
          <SiteProvider siteName={siteName} announcement={announcement}>
            <MotionProvider>
              <ServiceWorkerRegister />
              <NavbarGate>
                <Suspense fallback={<TopNavbarSkeleton />}>
                  <TopNavbar />
                </Suspense>
              </NavbarGate>
              {children}
              <GlobalErrorIndicator />
            </MotionProvider>
          </SiteProvider>
        </GlobalCacheProvider>
      </body>
    </html>
  );
}
