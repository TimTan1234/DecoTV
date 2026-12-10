import React from 'react';

import MobileBottomNav from './MobileBottomNav';
import MobileHeader from './MobileHeader';

interface PageLayoutProps {
  children: React.ReactNode;
  activePath?: string;
  hideMobileHeader?: boolean;
}

const PageLayout = ({
  children,
  activePath = '/',
  hideMobileHeader = false,
}: PageLayoutProps) => {
  return (
    <div className='w-full min-h-dvh'>
      {/* 移动端头部 */}
      {!hideMobileHeader && (
        <MobileHeader showBackButton={activePath === '/play'} />
      )}

      {/* 主要布局容器：顶部导航占位 */}
      <div
        className={`w-full min-h-dvh md:min-h-auto ${
          hideMobileHeader
            ? 'pt-0 md:pt-[4.5rem]'
            : 'pt-[calc(3rem+env(safe-area-inset-top))] md:pt-[4.5rem]'
        }`}
      >
        {/* 主内容区域 */}
        <div className='relative min-w-0 flex-1 transition-all duration-300'>
          {/* 主内容 */}
          <main className='flex-1 md:min-h-0 pb-[calc(5.5rem+env(safe-area-inset-bottom))] md:pb-0'>
            {children}
          </main>
        </div>
      </div>

      {/* 移动端底部导航 */}
      <div className='md:hidden'>
        <MobileBottomNav activePath={activePath} />
      </div>
    </div>
  );
};

export default PageLayout;
