import React from 'react';

import { BackButton } from './BackButton';
import MobileBottomNav from './MobileBottomNav';
import MobileHeader from './MobileHeader';

interface PageLayoutProps {
  children: React.ReactNode;
  activePath?: string;
}

const PageLayout = ({ children, activePath = '/' }: PageLayoutProps) => {
  return (
    <div className='w-full min-h-dvh'>
      {/* 移动端头部 */}
      <MobileHeader showBackButton={activePath === '/play'} />

      {/* 主要布局容器：桌面端移除侧边栏，改为顶部导航占位 */}
      <div className='w-full min-h-dvh md:min-h-auto pt-[calc(3rem+env(safe-area-inset-top))] md:pt-17'>
        {/* 主内容区域 */}
        <div className='relative min-w-0 flex-1 transition-all duration-300'>
          {/* 桌面端左上角返回按钮 */}
          {activePath === '/play' && (
            <div className='absolute top-3 left-1 z-20 hidden md:flex'>
              <BackButton />
            </div>
          )}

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
