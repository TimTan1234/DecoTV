'use client';

import { useMediaPlayer } from '@vidstack/react';
import {
  forwardRef,
  type MutableRefObject,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';

import { SHORTCUTS_DATA } from '@/lib/player/shortcuts-data';

import { useMediaSelector, usePlayerUi } from './PlayerContext';
import PlayerIcon from './PlayerIcon';

/** 距离片尾多少秒时显示下一集卡片 */
export const NEXT_CARD_LEAD_SECONDS = 90;

// ---------- HUD：中上部的短提示（音量、亮度、跳转、倍速等） ----------

export interface PlayerHudHandle {
  show: (content: ReactNode, ms?: number) => void;
  hide: () => void;
}

export const PlayerHud = forwardRef<PlayerHudHandle>(
  function PlayerHud(_props, ref) {
    const [content, setContent] = useState<ReactNode>(null);
    const [shown, setShown] = useState(false);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const hide = useCallback(() => {
      if (timer.current) clearTimeout(timer.current);
      setShown(false);
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        show(next, ms = 700) {
          setContent(next);
          setShown(true);
          if (timer.current) clearTimeout(timer.current);
          if (ms) timer.current = setTimeout(() => setShown(false), ms);
        },
        hide,
      }),
      [hide],
    );

    useEffect(
      () => () => {
        if (timer.current) clearTimeout(timer.current);
      },
      [],
    );

    return (
      <div
        className='dp-hud'
        role='status'
        aria-live='polite'
        data-show={shown ? '' : undefined}
      >
        {content}
      </div>
    );
  },
);

/** 带进度条的 HUD 内容，v 取值 0-1 */
export function HudBar({ label, value }: { label: string; value: number }) {
  const pct = Math.round(value * 100);
  return (
    <>
      {label}
      <span className='dp-hud-bar'>
        <i style={{ inlineSize: `${pct}%` }} />
      </span>
      <span className='dp-num'>{pct}%</span>
    </>
  );
}

// ---------- 加载中 ----------

export function LoadingOverlay({ forcedText }: { forcedText?: string | null }) {
  const busy = useMediaSelector(
    (s) => (s.waiting || !s.canPlay) && !s.error,
    true,
  );
  if (!busy && !forcedText) return null;
  return (
    <div
      className={`dp-loading${forcedText ? ' dp-loading-mask' : ''}`}
      role='status'
    >
      <div className='dp-spinner' />
      {forcedText ? <span>{forcedText}</span> : null}
    </div>
  );
}

// ---------- 画面中央的播放按钮（暂停时） ----------

export function CenterPlay() {
  const { togglePlay } = usePlayerUi();
  const visible = useMediaSelector((s) => s.paused && !s.waiting, false);
  if (!visible) return null;
  return (
    <button
      type='button'
      className='dp-center-play'
      aria-label='播放'
      onClick={togglePlay}
    >
      <PlayerIcon name='play' />
    </button>
  );
}

// ---------- 起播提示 ----------

export function ResumeToast({
  text,
  onRestart,
}: {
  text: string;
  onRestart: () => void;
}) {
  return (
    <div className='dp-toast' data-show='' role='status'>
      <span>{text}</span>
      <button type='button' onClick={onRestart}>
        从头播放
      </button>
    </div>
  );
}

// ---------- 更好的源提示 ----------

// 停留 30 秒；鼠标悬停或按钮获得焦点时暂停倒计时，移开后重新计时
const SOURCE_HINT_AUTO_DISMISS_MS = 30000;

export function SourceHintToast({
  text,
  onSwitch,
  onDismiss,
}: {
  text: string;
  onSwitch: () => void;
  onDismiss: () => void;
}) {
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const [holding, setHolding] = useState(false);
  useEffect(() => {
    if (holding) return;
    const timer = setTimeout(
      () => dismissRef.current(),
      SOURCE_HINT_AUTO_DISMISS_MS,
    );
    return () => clearTimeout(timer);
  }, [text, holding]);

  return (
    <div
      className='dp-toast dp-source-hint'
      data-show=''
      role='status'
      onPointerEnter={() => setHolding(true)}
      onPointerLeave={() => setHolding(false)}
      onFocus={() => setHolding(true)}
      onBlur={() => setHolding(false)}
    >
      <span>{text}</span>
      <button type='button' onClick={onSwitch}>
        切换
      </button>
      <button type='button' onClick={onDismiss}>
        忽略
      </button>
    </div>
  );
}

// ---------- 跳过片头 ----------

export function SkipIntroChip({ introEnd }: { introEnd: number }) {
  const player = useMediaPlayer();
  const { hud } = usePlayerUi();
  const visible = useMediaSelector(
    (s) => introEnd > 0 && s.currentTime > 1 && s.currentTime < introEnd - 2,
    false,
    [introEnd],
  );
  if (!visible) return null;
  return (
    <button
      type='button'
      className='dp-chip'
      data-show=''
      onClick={() => {
        if (player) player.currentTime = introEnd;
        hud.current?.show('已跳过片头');
      }}
    >
      跳过片头 ›
    </button>
  );
}

// ---------- 下一集卡片 ----------

export interface NextFlow {
  /** 本集内卡片是否出现过 */
  shown: boolean;
  /** 用户是否点了取消 */
  dismissed: boolean;
}

export function NextEpisodeCard({
  hasNext,
  nextTitle,
  flow,
  onNext,
}: {
  hasNext: boolean;
  nextTitle?: string;
  flow: MutableRefObject<NextFlow>;
  onNext: () => void;
}) {
  const [, rerender] = useState(0);
  const seconds = useMediaSelector((s) => {
    const left = s.duration - s.currentTime;
    return s.duration > NEXT_CARD_LEAD_SECONDS &&
      left > 0 &&
      left <= NEXT_CARD_LEAD_SECONDS
      ? Math.ceil(left)
      : 0;
  }, 0);
  const visible = hasNext && seconds > 0 && !flow.current.dismissed;

  useEffect(() => {
    if (visible) flow.current.shown = true;
  }, [visible, flow]);

  if (!visible) return null;
  return (
    <div className='dp-next-card' data-show=''>
      <div>
        <div className='dp-sub'>
          下一集将在 <span className='dp-num'>{seconds}</span> 秒后播放
        </div>
        {nextTitle ? <div>{nextTitle}</div> : null}
      </div>
      <div className='dp-actions'>
        <button
          type='button'
          onClick={() => {
            flow.current.dismissed = true;
            rerender((n) => n + 1);
          }}
        >
          取消
        </button>
        <button type='button' className='dp-go' onClick={onNext}>
          立即播放
        </button>
      </div>
    </div>
  );
}

// ---------- 错误 ----------

export function ErrorOverlay({
  onSwitchSource,
}: {
  onSwitchSource?: () => void;
}) {
  const message = useMediaSelector(
    (s) => (s.error && !s.started ? s.error.message || '当前源加载失败' : ''),
    '',
  );
  if (!message) return null;
  return (
    <div className='dp-err' data-show='' role='alert'>
      <div>当前源加载失败</div>
      <div className='dp-sub'>{message}</div>
      {onSwitchSource ? (
        <button type='button' onClick={onSwitchSource}>
          切换到下一个源
        </button>
      ) : null}
    </div>
  );
}

// ---------- 快捷键帮助 ----------

export function ShortcutsModal() {
  const { shortcutsOpen, setShortcutsOpen } = usePlayerUi();
  if (!shortcutsOpen) return null;
  return (
    <div
      className='dp-modal-backdrop'
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) setShortcutsOpen(false);
      }}
    >
      <div className='dp-modal' role='dialog' aria-label='键盘快捷键'>
        <div className='dp-modal-head'>
          <span>键盘快捷键</span>
          <button
            type='button'
            aria-label='关闭'
            onClick={() => setShortcutsOpen(false)}
          >
            &times;
          </button>
        </div>
        <div className='dp-modal-body'>
          {SHORTCUTS_DATA.map((section) => (
            <div key={section.category}>
              <div className='dp-modal-title'>{section.category}</div>
              {section.items.map((item) => (
                <div className='dp-modal-row' key={item.keys}>
                  <kbd>{item.keys}</kbd>
                  <span>{item.description}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
