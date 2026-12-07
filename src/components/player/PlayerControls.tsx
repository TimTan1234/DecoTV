'use client';

import { useMediaPlayer, useMediaState } from '@vidstack/react';
import {
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
} from 'react';

import type { DanmukuSettings } from '@/lib/player/danmaku-settings';
import { formatPlayerTime } from '@/lib/player/player-logic';

import { type PlayerPanel, usePlayerUi } from './PlayerContext';
import PlayerIcon, { type PlayerIconName } from './PlayerIcon';
import type {
  PlayerAudioTrack,
  PlayerCast,
  PlayerEpisodes,
  PlayerSettingItem,
} from './types';

export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

const DANMAKU_AREA_LABELS: Record<number, string> = {
  0.25: '1/4 屏',
  0.5: '半屏',
  0.75: '3/4 屏',
  1: '全屏',
};

const DANMAKU_MODE_LABELS = [
  { mode: 0 as const, label: '滚动' },
  { mode: 1 as const, label: '顶部' },
  { mode: 2 as const, label: '底部' },
];

function areaFromMargin(margin: DanmukuSettings['margin']): number {
  const bottom = margin[1];
  if (typeof bottom === 'string') {
    const pct = parseFloat(bottom);
    if (Number.isFinite(pct)) {
      return Math.min(1, Math.max(0.25, 1 - pct / 100));
    }
  }
  return 1;
}

function IconButton({
  icon,
  label,
  className = '',
  pressed,
  expanded,
  panelButton,
  onClick,
  children,
}: {
  icon?: PlayerIconName;
  label: string;
  className?: string;
  pressed?: boolean;
  expanded?: boolean;
  panelButton?: boolean;
  onClick: () => void;
  children?: ReactNode;
}) {
  return (
    <button
      type='button'
      className={`dp-btn ${className}`}
      aria-label={label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      data-panel-btn={panelButton ? '' : undefined}
      onClick={onClick}
    >
      {icon ? <PlayerIcon name={icon} /> : null}
      {children}
    </button>
  );
}

// ---------- 进度条：直接写 DOM，播放时不触发 React 渲染 ----------

function ProgressBar({
  introEnd,
  scrubbing,
  timeRef,
}: {
  introEnd: number;
  scrubbing: RefObject<boolean>;
  timeRef: RefObject<HTMLElement | null>;
}) {
  const player = useMediaPlayer();
  const seekRef = useRef<HTMLInputElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const markRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!player) return;
    return player.subscribe(({ currentTime, duration, bufferedEnd }) => {
      const seek = seekRef.current;
      if (!seek) return;
      if (!scrubbing.current) {
        seek.max = String(duration || 0);
        seek.value = String(currentTime);
        seek.style.setProperty(
          '--played',
          `${duration ? (currentTime / duration) * 100 : 0}%`,
        );
      }
      seek.style.setProperty(
        '--buffered',
        `${duration ? (bufferedEnd / duration) * 100 : 0}%`,
      );
      const mark = markRef.current;
      if (mark) {
        const show = introEnd > 0 && duration > 0 && introEnd < duration;
        mark.style.display = show ? '' : 'none';
        if (show) mark.style.left = `${(introEnd / duration) * 100}%`;
      }
    });
  }, [player, introEnd, scrubbing]);

  const onInput = () => {
    const seek = seekRef.current;
    if (!seek || !player) return;
    scrubbing.current = true;
    const t = Number(seek.value);
    seek.style.setProperty(
      '--played',
      `${(t / (player.duration || 1)) * 100}%`,
    );
    if (timeRef.current) {
      timeRef.current.textContent = `${formatPlayerTime(t)} / ${formatPlayerTime(player.duration)}`;
    }
  };

  const onChange = () => {
    if (seekRef.current && player) {
      player.currentTime = Number(seekRef.current.value);
    }
    scrubbing.current = false;
  };

  const onPointerMove = (e: PointerEvent<HTMLInputElement>) => {
    const seek = seekRef.current;
    const tip = tipRef.current;
    if (!seek || !tip || !player) return;
    const r = seek.getBoundingClientRect();
    const p = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    tip.textContent = formatPlayerTime(p * (player.duration || 0));
    tip.style.left = `${p * 100}%`;
  };

  return (
    <>
      <div className='dp-progress'>
        <input
          ref={seekRef}
          type='range'
          min={0}
          max={0}
          step={0.1}
          defaultValue={0}
          aria-label='播放进度'
          onInput={onInput}
          onChange={onChange}
          onPointerMove={onPointerMove}
        />
        <div className='dp-marks'>
          <span
            ref={markRef}
            className='dp-mark'
            style={{ display: 'none' }}
            title='片头结束'
          />
        </div>
        <div ref={tipRef} className='dp-tip dp-num'>
          00:00
        </div>
      </div>
    </>
  );
}

// ---------- 弹幕设置面板 ----------

function DanmakuPanel({
  settings,
  onChange,
}: {
  settings: DanmukuSettings;
  onChange: (partial: Partial<DanmukuSettings>) => void;
}) {
  const area = areaFromMargin(settings.margin);
  const toggleMode = (mode: 0 | 1 | 2) => {
    const has = settings.modes.includes(mode);
    const next = has
      ? settings.modes.filter((m) => m !== mode)
      : [...settings.modes, mode];
    // 至少保留一种弹幕类型
    if (next.length > 0) onChange({ modes: next });
  };

  return (
    <div className='dp-panel' data-open='' aria-label='弹幕设置'>
      <label>
        <span>
          不透明度 <output>{Math.round(settings.opacity * 100)}%</output>
        </span>
        <input
          type='range'
          min={0.2}
          max={1}
          step={0.05}
          value={settings.opacity}
          onChange={(e) => onChange({ opacity: Number(e.target.value) })}
        />
      </label>
      <label>
        <span>
          密度 <output>{Math.round(settings.density * 100)}%</output>
        </span>
        <input
          type='range'
          min={0.1}
          max={1}
          step={0.05}
          value={settings.density}
          onChange={(e) => onChange({ density: Number(e.target.value) })}
        />
      </label>
      <label>
        <span>
          显示区域 <output>{DANMAKU_AREA_LABELS[area] ?? ''}</output>
        </span>
        <input
          type='range'
          min={0.25}
          max={1}
          step={0.25}
          value={area}
          onChange={(e) =>
            onChange({
              margin: [
                settings.margin[0],
                `${Math.round((1 - Number(e.target.value)) * 100)}%`,
              ],
            })
          }
        />
      </label>
      <label>
        <span>
          字号 <output>{settings.fontSize}px</output>
        </span>
        <input
          type='range'
          min={14}
          max={40}
          step={1}
          value={settings.fontSize}
          onChange={(e) => onChange({ fontSize: Number(e.target.value) })}
        />
      </label>
      <label>
        <span>
          速度 <output>{settings.speed}s</output>
        </span>
        {/* 数值越小越快：弹幕穿过屏幕的秒数 */}
        <input
          type='range'
          min={2}
          max={10}
          step={1}
          value={settings.speed}
          onChange={(e) => onChange({ speed: Number(e.target.value) })}
        />
      </label>
      <div className='dp-chips'>
        {DANMAKU_MODE_LABELS.map(({ mode, label }) => (
          <button
            key={mode}
            type='button'
            className='dp-opt-chip'
            aria-pressed={settings.modes.includes(mode)}
            onClick={() => toggleMode(mode)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------- 控制栏 ----------

interface PlayerControlsProps {
  title?: string;
  introEnd: number;
  hasNext: boolean;
  onNext?: () => void;
  danmakuEnabled: boolean;
  danmakuSettings: DanmukuSettings;
  onDanmakuSettingsChange: (partial: Partial<DanmukuSettings>) => void;
  episodes?: PlayerEpisodes;
  onOpenEpisodes?: () => void;
  settingItems?: PlayerSettingItem[];
  audioTracks?: PlayerAudioTrack[];
  audioTrackSwitching?: boolean;
  onAudioTrackSelect?: (key: string) => void;
  cast?: PlayerCast;
}

export default function PlayerControls({
  title,
  introEnd,
  hasNext,
  onNext,
  danmakuEnabled,
  danmakuSettings,
  onDanmakuSettingsChange,
  episodes,
  onOpenEpisodes,
  settingItems,
  audioTracks,
  audioTrackSwitching,
  onAudioTrackSelect,
  cast,
}: PlayerControlsProps) {
  const player = useMediaPlayer();
  const ui = usePlayerUi();
  const { isFull, openPanel, togglePanel, closePanels, hud, togglePlay } = ui;

  const paused = useMediaState('paused');
  const muted = useMediaState('muted');
  const volume = useMediaState('volume');
  const rate = useMediaState('playbackRate');
  const canPip = useMediaState('canPictureInPicture');
  const pip = useMediaState('pictureInPicture');
  const timeRef = useRef<HTMLElement>(null);
  const scrubbing = useRef(false);

  // 时间文字：直接写 DOM，拖动进度条时由 ProgressBar 接管
  useEffect(() => {
    if (!player) return;
    return player.subscribe(({ currentTime, duration }) => {
      if (scrubbing.current || !timeRef.current) return;
      timeRef.current.textContent = `${formatPlayerTime(currentTime)} / ${formatPlayerTime(duration)}`;
    });
  }, [player]);

  const setRate = (r: number) => {
    if (!player) return;
    player.playbackRate = r;
    hud.current?.show(`${r}x 倍速`);
    closePanels();
  };

  const openEpisodes = () => {
    if (!isFull && onOpenEpisodes) {
      onOpenEpisodes();
      return;
    }
    togglePanel('episodes');
  };

  const panelButton = (panel: PlayerPanel) => openPanel === panel;
  const audioLabel = audioTrackSwitching
    ? '音轨切换中...'
    : audioTracks?.find((t) => t.selected)?.label || '音轨';

  return (
    <>
      <div className='dp-chrome dp-top'>
        <button
          type='button'
          className='dp-btn'
          aria-label='退出全屏'
          onClick={() => ui.toggleFullscreen()}
        >
          <PlayerIcon name='back' />
        </button>
        <div className='dp-title'>{title}</div>
      </div>

      <div className='dp-chrome dp-bottom'>
        <ProgressBar
          introEnd={introEnd}
          scrubbing={scrubbing}
          timeRef={timeRef}
        />
        <div className='dp-row'>
          <IconButton
            icon={paused ? 'play' : 'pause'}
            label={paused ? '播放' : '暂停'}
            onClick={togglePlay}
          />
          {hasNext && onNext ? (
            <IconButton
              icon='next'
              label='下一集'
              className='dp-hide-sm'
              onClick={onNext}
            />
          ) : null}
          <div className='dp-vol'>
            <IconButton
              icon={muted || volume === 0 ? 'mute' : 'vol'}
              label='静音'
              onClick={() => {
                if (player) player.muted = !player.muted;
              }}
            />
            <input
              type='range'
              min={0}
              max={1}
              step={0.01}
              value={muted ? 0 : volume}
              aria-label='音量'
              onChange={(e) => {
                if (!player) return;
                const v = Number(e.target.value);
                player.volume = v;
                player.muted = v === 0;
              }}
            />
          </div>
          <span ref={timeRef} className='dp-time dp-num'>
            00:00 / 00:00
          </span>
          <span className='dp-spacer' />

          {audioTracks && audioTracks.length >= 2 ? (
            <button
              type='button'
              className='dp-btn dp-text'
              aria-label='音轨'
              aria-expanded={panelButton('audio')}
              data-panel-btn=''
              onClick={() => togglePanel('audio')}
            >
              <PlayerIcon name='audio' />
              <span className='dp-ellipsis dp-hide-sm'>{audioLabel}</span>
            </button>
          ) : null}
          {cast ? (
            <button
              type='button'
              className={`dp-btn${cast.state === 'connected' ? ' dp-active' : ''}`}
              aria-label={cast.label}
              title={cast.label}
              data-cast-state={cast.state}
              onClick={cast.onClick}
            >
              <PlayerIcon name='cast' />
            </button>
          ) : null}
          {danmakuEnabled ? (
            <>
              <IconButton
                icon='dm'
                label='弹幕开关'
                pressed={danmakuSettings.visible}
                onClick={() => {
                  const visible = !danmakuSettings.visible;
                  onDanmakuSettingsChange({ visible });
                  hud.current?.show(visible ? '弹幕已开启' : '弹幕已关闭');
                }}
              />
              <IconButton
                icon='gear'
                label='弹幕设置'
                className='dp-hide-touch'
                expanded={panelButton('danmaku')}
                panelButton
                onClick={() => togglePanel('danmaku')}
              />
            </>
          ) : null}
          {settingItems && settingItems.length > 0 ? (
            <IconButton
              icon='list'
              label='播放设置'
              expanded={panelButton('settings')}
              panelButton
              onClick={() => togglePanel('settings')}
            />
          ) : null}
          {episodes && episodes.total > 1 ? (
            <button
              type='button'
              // 窄屏（手机竖屏）页面下方已有「选集 · 换源」入口，这里隐藏以腾出空间
              className='dp-btn dp-text dp-hide-sm'
              aria-expanded={panelButton('episodes')}
              data-panel-btn=''
              onClick={openEpisodes}
            >
              选集
            </button>
          ) : null}
          <button
            type='button'
            className='dp-btn dp-text dp-num'
            aria-label='倍速'
            aria-expanded={panelButton('rate')}
            data-panel-btn=''
            onClick={() => togglePanel('rate')}
          >
            {rate === 1 ? '倍速' : `${rate}x`}
          </button>
          {canPip ? (
            <IconButton
              icon='pip'
              label='画中画'
              className='dp-hide-sm dp-hide-touch'
              pressed={pip}
              onClick={() => {
                if (!player) return;
                (pip
                  ? player.exitPictureInPicture()
                  : player.enterPictureInPicture()
                ).catch(() => {});
              }}
            />
          ) : null}
          <IconButton
            icon='theater'
            label='网页全屏'
            className='dp-hide-sm dp-hide-touch'
            pressed={ui.theater}
            onClick={() => ui.toggleTheater()}
          />
          <IconButton
            icon={isFull ? 'fsExit' : 'fs'}
            label={isFull ? '退出全屏' : '全屏'}
            onClick={() => ui.toggleFullscreen()}
          />
        </div>
      </div>

      {openPanel === 'rate' ? (
        <div className='dp-panel' data-open='' role='menu' aria-label='倍速'>
          {PLAYBACK_RATES.map((r) => (
            <button
              key={r}
              type='button'
              role='menuitemradio'
              className='dp-opt dp-num'
              aria-checked={r === rate}
              onClick={() => setRate(r)}
            >
              <span>{r === 1 ? '正常' : `${r}x`}</span>
            </button>
          ))}
        </div>
      ) : null}

      {openPanel === 'danmaku' ? (
        <DanmakuPanel
          settings={danmakuSettings}
          onChange={onDanmakuSettingsChange}
        />
      ) : null}

      {openPanel === 'settings' && settingItems ? (
        <div
          className='dp-panel'
          data-open=''
          role='menu'
          aria-label='播放设置'
        >
          {settingItems.map((item) => (
            <button
              key={item.id}
              type='button'
              role={item.type === 'switch' ? 'menuitemcheckbox' : 'menuitem'}
              className='dp-opt'
              aria-checked={item.type === 'switch' ? !!item.checked : undefined}
              onClick={item.onSelect}
            >
              <span>{item.label}</span>
              <span className='dp-opt-value'>
                {item.type === 'switch'
                  ? item.checked
                    ? '开'
                    : '关'
                  : item.value}
              </span>
            </button>
          ))}
          <button
            type='button'
            role='menuitem'
            className='dp-opt'
            onClick={() => {
              closePanels();
              ui.setShortcutsOpen(true);
            }}
          >
            <span>快捷键帮助</span>
            <span className='dp-opt-value'>?</span>
          </button>
        </div>
      ) : null}

      {openPanel === 'audio' && audioTracks ? (
        <div className='dp-panel' data-open='' role='menu' aria-label='音轨'>
          {audioTracks.map((track) => (
            <button
              key={track.key}
              type='button'
              role='menuitemradio'
              className='dp-opt'
              aria-checked={track.selected}
              onClick={() => {
                closePanels();
                onAudioTrackSelect?.(track.key);
              }}
            >
              <span>{track.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      {episodes ? (
        <aside
          className='dp-drawer'
          data-open={openPanel === 'episodes' ? '' : undefined}
          aria-label='选集'
        >
          <div className='dp-section-head'>
            <h2>选集</h2>
            <span className='dp-hint'>
              {episodes.current + 1} / {episodes.total}
            </span>
          </div>
          <div className='dp-eps'>
            {Array.from({ length: episodes.total }, (_, i) => (
              <button
                key={i}
                type='button'
                className='dp-ep dp-num'
                title={episodes.titles?.[i]}
                aria-current={i === episodes.current ? 'true' : undefined}
                onClick={() => {
                  closePanels();
                  if (i !== episodes.current) episodes.onSelect(i);
                }}
              >
                {i + 1}
              </button>
            ))}
          </div>
        </aside>
      ) : null}
    </>
  );
}

export function LockButton() {
  const { locked, setLocked, hud } = usePlayerUi();
  return (
    <button
      type='button'
      className='dp-lock'
      aria-label='锁定屏幕'
      aria-pressed={locked}
      onClick={(e) => {
        e.stopPropagation();
        setLocked(!locked);
        hud.current?.show(locked ? '已解锁' : '屏幕已锁定');
      }}
    >
      <PlayerIcon name={locked ? 'lock' : 'unlock'} />
    </button>
  );
}
