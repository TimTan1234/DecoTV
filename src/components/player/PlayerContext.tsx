'use client';

import { type MediaState, useMediaPlayer } from '@vidstack/react';
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from 'react';

import type { PlayerHudHandle } from './PlayerOverlays';

export type PlayerPanel = 'rate' | 'settings' | 'audio' | 'episodes';

/** 播放器内部子组件共享的界面状态和动作 */
export interface PlayerUi {
  /** 全屏或网页全屏 */
  isFull: boolean;
  theater: boolean;
  locked: boolean;
  setLocked: (locked: boolean) => void;
  openPanel: PlayerPanel | null;
  togglePanel: (panel: PlayerPanel) => void;
  closePanels: () => void;
  showUI: () => void;
  toggleUI: () => void;
  toggleTheater: (force?: boolean) => void;
  toggleFullscreen: () => void;
  togglePlay: () => void;
  seekByUser: (time: number) => void;
  hud: React.RefObject<PlayerHudHandle | null>;
  shortcutsOpen: boolean;
  setShortcutsOpen: (open: boolean) => void;
}

const PlayerUiContext = createContext<PlayerUi | null>(null);

export function PlayerUiProvider({
  value,
  children,
}: {
  value: PlayerUi;
  children: ReactNode;
}) {
  return (
    <PlayerUiContext.Provider value={value}>
      {children}
    </PlayerUiContext.Provider>
  );
}

export function usePlayerUi(): PlayerUi {
  const ctx = useContext(PlayerUiContext);
  if (!ctx) throw new Error('usePlayerUi must be used inside <DecoPlayer>');
  return ctx;
}

/**
 * 订阅播放器状态的某个派生值。选择函数只读取需要的字段，
 * 只有派生值真的变化时才会重新渲染，适合 currentTime 这类高频状态。
 */
export function useMediaSelector<T>(
  selector: (state: Readonly<MediaState>) => T,
  fallback: T,
  deps: unknown[] = [],
): T {
  const player = useMediaPlayer();
  const [value, setValue] = useState<T>(fallback);

  useEffect(() => {
    if (!player) return;
    return player.subscribe((state) => setValue(selector(state)));
    // selector 通常是内联函数，只在 player 或 deps 变化时重新订阅
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [player, ...deps]);

  return value;
}
