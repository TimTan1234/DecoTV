'use client';

import { useMediaPlayer } from '@vidstack/react';
import { useEffect, useRef } from 'react';

import type { DanmukuSettings } from '@/lib/player/danmaku-settings';
import {
  keepByDensity,
  lowerBoundByTime,
  pickDanmakuLane,
  resolveDanmakuArea,
  scrollLaneBusyUntil,
} from '@/lib/player/player-logic';
import type { DanmuItem } from '@/hooks/useDanmu';

type DanmakuAnimation = ReturnType<HTMLElement['animate']>;
type AnimateKeyframes = Parameters<HTMLElement['animate']>[0];

interface DanmakuLayerProps {
  items: DanmuItem[];
  settings: DanmukuSettings;
}

/** 固定弹幕（顶部、底部）停留时间 */
const FIXED_DURATION_MS = 4000;
/** 时间跳变超过这个值（秒）按拖动进度处理，清空并重新定位 */
const SEEK_JUMP_SECONDS = 2;
/** 弹幕时间比当前时间早超过这个值（秒）就不再补发 */
const LATE_LIMIT_SECONDS = 1;

/**
 * 用 DOM + Web Animations 渲染弹幕，动画只用 transform，由合成线程执行。
 * 数据按视频时间同步：暂停时动画暂停，跳转进度时清空，同一行满了就丢弃。
 */
export default function DanmakuLayer({ items, settings }: DanmakuLayerProps) {
  const player = useMediaPlayer();
  const layerRef = useRef<HTMLDivElement>(null);
  // 设置变化不重建订阅，通过 ref 读取最新值
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  useEffect(() => {
    const layer = layerRef.current;
    if (!player || !layer) return;

    const sorted = [...items].sort((a, b) => a.time - b.time);
    const anims = new Set<DanmakuAnimation>();
    const laneFree = {
      scroll: [] as number[],
      top: [] as number[],
      bottom: [] as number[],
    };
    let cursor = lowerBoundByTime(sorted, player.currentTime);
    let lastTime = player.currentTime;
    let wasPaused = true;

    const clear = () => {
      for (const a of anims) a.cancel();
      anims.clear();
      layer.replaceChildren();
      laneFree.scroll = [];
      laneFree.top = [];
      laneFree.bottom = [];
    };

    const spawn = (item: DanmuItem) => {
      const cfg = settingsRef.current;
      const mode = item.mode === 1 || item.mode === 2 ? item.mode : 0;
      if (!cfg.visible || !cfg.modes.includes(mode)) return;

      const W = layer.clientWidth;
      const H = layer.clientHeight;
      if (!W || !H) return;

      const fontSize = cfg.fontSize * Math.min(1, Math.max(0.6, W / 900));
      const lineH = Math.round(fontSize * 1.4);
      const { top, usable } = resolveDanmakuArea(H, cfg.margin);
      const lanes = Math.floor(usable / lineH);
      if (lanes < 1) return;

      const now = performance.now();
      const pool =
        mode === 1
          ? laneFree.top
          : mode === 2
            ? laneFree.bottom
            : laneFree.scroll;
      const lane = pickDanmakuLane(pool, lanes, now);
      if (lane < 0) return; // 所有行都忙：丢弃而不是重叠

      const el = document.createElement('div');
      el.className = 'dp-dm';
      el.textContent = item.text;
      el.style.fontSize = `${fontSize}px`;
      el.style.opacity = String(cfg.opacity);
      el.style.color = item.color || '#fff';
      const y =
        mode === 2 ? top + usable - (lane + 1) * lineH : top + lane * lineH;
      el.style.top = `${y}px`;
      layer.append(el);

      const w = el.offsetWidth;
      const rate = Math.max(0.5, player.playbackRate) ** 0.5;
      let keyframes: AnimateKeyframes;
      let duration: number;
      if (mode === 0) {
        duration = (cfg.speed * 1000) / rate;
        pool[lane] = scrollLaneBusyUntil(now, duration, w, W);
        keyframes = [
          { transform: `translateX(${W}px)` },
          { transform: `translateX(${-w}px)` },
        ];
      } else {
        duration = FIXED_DURATION_MS;
        pool[lane] = now + duration;
        const x = Math.max(0, (W - w) / 2);
        keyframes = [
          { transform: `translateX(${x}px)` },
          { transform: `translateX(${x}px)` },
        ];
      }

      const anim = el.animate(keyframes, { duration, easing: 'linear' });
      anims.add(anim);
      if (player.paused) anim.pause();
      anim.onfinish = anim.oncancel = () => {
        anims.delete(anim);
        el.remove();
      };
    };

    const unsubscribe = player.subscribe(
      ({ currentTime, paused, waiting, seeking }) => {
        const stalled = paused || waiting;
        if (stalled !== wasPaused) {
          wasPaused = stalled;
          for (const a of anims) stalled ? a.pause() : a.play();
        }

        const jumped =
          seeking || Math.abs(currentTime - lastTime) > SEEK_JUMP_SECONDS;
        lastTime = currentTime;
        if (jumped) {
          clear();
          cursor = lowerBoundByTime(sorted, currentTime);
          return;
        }
        if (stalled) return;

        const density = settingsRef.current.density;
        while (cursor < sorted.length && sorted[cursor].time <= currentTime) {
          const item = sorted[cursor];
          if (
            currentTime - item.time <= LATE_LIMIT_SECONDS &&
            keepByDensity(cursor, density)
          ) {
            spawn(item);
          }
          cursor += 1;
        }
      },
    );

    return () => {
      unsubscribe();
      clear();
    };
  }, [player, items]);

  // 关闭弹幕时立刻清掉屏幕上已有的弹幕
  useEffect(() => {
    if (!settings.visible) layerRef.current?.replaceChildren();
  }, [settings.visible]);

  // 不透明度变化立即作用于已显示的弹幕
  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    for (const el of Array.from(layer.children)) {
      (el as HTMLElement).style.opacity = String(settings.opacity);
    }
  }, [settings.opacity]);

  return (
    <div
      ref={layerRef}
      className='dp-layer dp-danmaku'
      aria-hidden='true'
      style={settings.visible ? undefined : { display: 'none' }}
    />
  );
}
