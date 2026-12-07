'use client';

import { useMediaPlayer } from '@vidstack/react';
import { type PointerEvent, useCallback, useRef } from 'react';

import {
  calcLevelFromDrag,
  calcSeekTarget,
  formatPlayerTime,
  type GestureMode,
  resolveGestureMode,
  resolveTapZone,
} from '@/lib/player/player-logic';

import { usePlayerUi } from './PlayerContext';
import { HudBar } from './PlayerOverlays';

const LONG_PRESS_MS = 400;
const LONG_PRESS_RATE = 2;
const DOUBLE_TAP_MS = 280;
const SINGLE_TAP_DELAY_MS = 220;
const DOUBLE_TAP_SEEK_SECONDS = 10;

interface GestureState {
  x: number;
  y: number;
  rect: ReturnType<HTMLElement['getBoundingClientRect']>;
  mode: GestureMode | null;
  startTime: number;
  startVolume: number;
  startBrightness: number;
  type: string;
  long: boolean;
  prevRate: number;
  target: number | null;
  longTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * 手势层：单击、双击、横向拖动调进度、左半边纵向调亮度、
 * 右半边纵向调音量、长按 2 倍速、锁屏。
 */
export default function PlayerGestures() {
  const player = useMediaPlayer();
  const ui = usePlayerUi();
  const { hud, locked, togglePlay, showUI, toggleUI, toggleFullscreen } = ui;

  const layerRef = useRef<HTMLDivElement>(null);
  const dimRef = useRef<HTMLDivElement>(null);
  const rippleL = useRef<HTMLDivElement>(null);
  const rippleR = useRef<HTMLDivElement>(null);
  const brightness = useRef(1);
  const gesture = useRef<GestureState | null>(null);
  const tapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTap = useRef(0);

  const flash = (el: HTMLDivElement | null) => {
    if (!el) return;
    delete el.dataset.show;
    void el.offsetWidth; // 重新触发动画
    el.dataset.show = '';
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !player || !layerRef.current) return;
    layerRef.current.setPointerCapture(e.pointerId);
    const state: GestureState = {
      x: e.clientX,
      y: e.clientY,
      rect: layerRef.current.getBoundingClientRect(),
      mode: null,
      startTime: player.currentTime,
      startVolume: player.volume,
      startBrightness: brightness.current,
      type: e.pointerType,
      long: false,
      prevRate: player.playbackRate,
      target: null,
      longTimer: null,
    };
    gesture.current = state;
    if (!locked) {
      state.longTimer = setTimeout(() => {
        if (state.mode || player.paused) return;
        state.long = true;
        state.prevRate = player.playbackRate;
        player.playbackRate = LONG_PRESS_RATE;
        hud.current?.show(`▶▶ 临时 ${LONG_PRESS_RATE}x`, 0);
      }, LONG_PRESS_MS);
    }
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const gs = gesture.current;
    // 鼠标不做拖动手势，进度条和音量条已经够用
    if (!gs || !player || gs.long || locked || gs.type === 'mouse') return;
    const dx = e.clientX - gs.x;
    const dy = e.clientY - gs.y;
    if (!gs.mode) {
      gs.mode = resolveGestureMode(dx, dy, gs.x, gs.rect.left, gs.rect.width);
      if (!gs.mode) return;
      if (gs.longTimer) clearTimeout(gs.longTimer);
    }

    if (gs.mode === 'seek') {
      gs.target = calcSeekTarget(
        gs.startTime,
        dx,
        gs.rect.width,
        player.duration,
      );
      const diff = gs.target - gs.startTime;
      hud.current?.show(
        <>
          <span className='dp-num'>
            {formatPlayerTime(gs.target)} / {formatPlayerTime(player.duration)}
          </span>
          <span className='dp-num dp-accent'>
            {diff >= 0 ? '+' : '-'}
            {formatPlayerTime(Math.abs(diff))}
          </span>
        </>,
        0,
      );
      return;
    }

    if (gs.mode === 'volume') {
      const v = calcLevelFromDrag(gs.startVolume, dy, gs.rect.height);
      player.volume = v;
      player.muted = v === 0;
      hud.current?.show(<HudBar label='音量' value={v} />, 0);
    } else {
      const v = calcLevelFromDrag(gs.startBrightness, dy, gs.rect.height);
      brightness.current = Math.max(0.2, v);
      if (dimRef.current)
        dimRef.current.style.opacity = String(1 - brightness.current);
      hud.current?.show(<HudBar label='亮度' value={brightness.current} />, 0);
    }
  };

  const endGesture = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const gs = gesture.current;
      if (!gs || !player) return;
      if (gs.longTimer) clearTimeout(gs.longTimer);
      gesture.current = null;

      if (gs.long) {
        player.playbackRate = gs.prevRate;
        hud.current?.hide();
        return;
      }
      if (gs.mode) {
        if (gs.mode === 'seek' && gs.target != null) {
          player.currentTime = gs.target;
        }
        setTimeout(() => hud.current?.hide(), 400);
        return;
      }
      if (e.type === 'pointercancel') return;
      if (locked) {
        toggleUI();
        return;
      }

      const now = performance.now();
      if (now - lastTap.current < DOUBLE_TAP_MS) {
        // 双击：触屏左右 ±10 秒、中间播放/暂停；鼠标切换全屏
        if (tapTimer.current) clearTimeout(tapTimer.current);
        lastTap.current = 0;
        if (gs.type === 'mouse') {
          toggleFullscreen();
          return;
        }
        const zone = resolveTapZone(gs.x, gs.rect.left, gs.rect.width);
        if (zone === 'left') {
          player.currentTime = Math.max(
            0,
            player.currentTime - DOUBLE_TAP_SEEK_SECONDS,
          );
          flash(rippleL.current);
        } else if (zone === 'right') {
          player.currentTime = Math.min(
            player.duration || Infinity,
            player.currentTime + DOUBLE_TAP_SEEK_SECONDS,
          );
          flash(rippleR.current);
        } else {
          togglePlay();
        }
        showUI();
        return;
      }

      lastTap.current = now;
      // 单击延迟执行，让双击有机会取消它
      tapTimer.current = setTimeout(() => {
        if (ui.openPanel) {
          ui.closePanels();
          return;
        }
        if (gs.type === 'mouse') togglePlay();
        else toggleUI();
      }, SINGLE_TAP_DELAY_MS);
    },
    [player, hud, locked, toggleUI, toggleFullscreen, togglePlay, showUI, ui],
  );

  return (
    <>
      <div className='dp-layer dp-dim' ref={dimRef} />
      <div
        className='dp-layer dp-gesture'
        ref={layerRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endGesture}
        onPointerCancel={endGesture}
        // 部分安卓浏览器会在没有 pointerup 的情况下释放捕获，兜底结束手势，避免提示卡在画面上
        onLostPointerCapture={endGesture}
      />
      <div className='dp-ripple dp-l' ref={rippleL}>
        « 10 秒
      </div>
      <div className='dp-ripple dp-r' ref={rippleR}>
        10 秒 »
      </div>
    </>
  );
}
