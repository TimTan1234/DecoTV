'use client';

import { useMemo, useState } from 'react';

import type { DanmuItem } from '@/hooks/useDanmu';

import DecoPlayer from '@/components/player/DecoPlayer';
import type { DecoPlayerHandle } from '@/components/player/types';

// 公开测试流。原型里的 files.vidstack.io 没有给 localhost 开 CORS，
// 所以这里改用同样公开且允许跨域的 Mux 测试流。
const STREAMS = [
  'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
  'https://test-streams.mux.dev/test_001/stream.m3u8',
];
const SHOW = 'Sprite Fight';
const EPISODE_COUNT = 12;
const DM_POOL = [
  '前方高能',
  '哈哈哈哈哈',
  '这画面太好了',
  '名场面来了',
  '打卡',
  '泪目',
  '这配乐绝了',
  '233333',
  '好可爱',
  '高能预警',
];

function buildDanmaku(): DanmuItem[] {
  return Array.from({ length: 600 }, (_, i) => ({
    time: 1 + i * 0.5,
    text: DM_POOL[i % DM_POOL.length],
    mode: (i % 17 === 0 ? 1 : i % 23 === 0 ? 2 : 0) as 0 | 1 | 2,
  }));
}

export default function DevPlayerClient() {
  const [episode, setEpisode] = useState(0);
  const [skipEnabled, setSkipEnabled] = useState(true);
  const [blockAd, setBlockAd] = useState(true);
  const danmaku = useMemo(buildDanmaku, []);
  const title = `${SHOW} · 第${episode + 1}集`;

  return (
    <div className='mx-auto max-w-5xl p-4 pt-24'>
      <h1 className='mb-3 text-lg font-semibold'>DecoPlayer 调试页</h1>
      <DecoPlayer
        ref={(handle) => {
          (window as unknown as { __dp?: DecoPlayerHandle | null }).__dp =
            handle;
        }}
        src={STREAMS[episode % 2]}
        title={title}
        getBlockAd={() => blockAd}
        introEnd={25}
        hasNext={episode < EPISODE_COUNT - 1}
        nextTitle={`第${episode + 2}集`}
        onNext={() => setEpisode((i) => Math.min(EPISODE_COUNT - 1, i + 1))}
        danmaku={danmaku}
        episodes={{
          total: EPISODE_COUNT,
          current: episode,
          onSelect: setEpisode,
        }}
        settingItems={[
          {
            id: 'blockad',
            label: '去广告',
            type: 'switch',
            checked: blockAd,
            onSelect: () => setBlockAd((v) => !v),
          },
          {
            id: 'skip',
            label: '跳过片头片尾',
            type: 'switch',
            checked: skipEnabled,
            onSelect: () => setSkipEnabled((v) => !v),
          },
        ]}
        cast={{ state: 'available', label: '投屏', onClick: () => {} }}
        onSwitchSource={() => setEpisode((i) => i)}
      />
    </div>
  );
}
