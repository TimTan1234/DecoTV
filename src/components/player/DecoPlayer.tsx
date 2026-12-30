'use client';

import {
  isHLSProvider,
  MediaPlayer,
  type MediaPlayerInstance,
  MediaProvider,
  type MediaProviderAdapter,
  Poster,
  useMediaState,
} from '@vidstack/react';
import Hls from 'hls.js';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';

import './deco-player.css';

import {
  markDirectManifestFailed,
  resolveDirectManifestUrl,
} from '@/lib/player/direct-manifest';
import {
  createAdFilterLoader,
  getHlsBufferConfig,
  getHlsStabilityConfig,
} from '@/lib/player/hls-config';
import { isLikelyHlsUrl } from '@/lib/player/hls-url';
import { formatPlayerTime, stepRate } from '@/lib/player/player-logic';
import { preconnectManifest, preconnectUrl } from '@/lib/player/preconnect';

import { mediaDuration } from './media-duration';
import { type PlayerPanel, PlayerUiProvider } from './PlayerContext';
import PlayerControls, { LockButton, PLAYBACK_RATES } from './PlayerControls';
import PlayerGestures from './PlayerGestures';
import {
  CenterPlay,
  ErrorOverlay,
  HudBar,
  LoadingOverlay,
  NextEpisodeCard,
  type NextFlow,
  PlayerHud,
  type PlayerHudHandle,
  ResumeToast,
  ShortcutsModal,
  SkipIntroChip,
  SourceHintToast,
} from './PlayerOverlays';
import type { DecoPlayerHandle, DecoPlayerProps } from './types';

const AUTO_HIDE_MS = 2800;
const RESUME_TOAST_MS = 6000;
const KEY_SEEK_STEP = 5;
const KEY_VOLUME_STEP = 0.1;

function canUseElementFullscreen() {
  if (typeof document === 'undefined') return false;
  const doc = document as typeof document & {
    webkitFullscreenEnabled?: boolean;
  };
  return Boolean(doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled);
}

function lockLandscape(lock: boolean) {
  try {
    const orientation = window.screen.orientation as {
      lock?: (type: string) => Promise<void>;
      unlock?: () => void;
    };
    if (lock) orientation.lock?.('landscape')?.catch(() => {});
    else orientation.unlock?.();
  } catch {
    // 不支持屏幕方向锁定时忽略
  }
}

/** 去掉 crossorigin、允许远程播放（投屏），与旧播放器保持一致 */
function prepareVideoElement(provider: MediaProviderAdapter | null) {
  const video = (provider as { video?: HTMLVideoElement } | null)?.video;
  if (!video) return;
  video.removeAttribute('crossorigin');
  video.disableRemotePlayback = false;
  video.removeAttribute('disableRemotePlayback');
}

const DecoPlayer = forwardRef<DecoPlayerHandle, DecoPlayerProps>(
  function DecoPlayer(props, ref) {
    const {
      src,
      title,
      poster,
      autoPlay = true,
      className,
      fill,
      videoFit = 'contain',
      introEnd = 0,
      hasNext = false,
      nextTitle,
      episodes,
      settingItems,
      audioTracks,
      audioTrackSwitching,
      cast,
      loadingText,
      topRightSlot,
      sourceHint,
    } = props;

    // 回调通过 ref 读取最新值，避免事件监听反复重绑
    const latest = useRef(props);
    latest.current = props;

    const playerRef = useRef<MediaPlayerInstance>(null);
    const stageRef = useRef<HTMLDivElement>(null);
    const hudRef = useRef<PlayerHudHandle>(null);
    const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const resumeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const nextFlow = useRef<NextFlow>({ shown: false, dismissed: false });

    const [theater, setTheater] = useState(false);
    const [locked, setLocked] = useState(false);
    const [openPanel, setOpenPanel] = useState<PlayerPanel | null>(null);
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const [resumeText, setResumeText] = useState<string | null>(null);

    const openPanelRef = useRef(openPanel);
    openPanelRef.current = openPanel;
    const theaterRef = useRef(theater);
    theaterRef.current = theater;

    const fullscreen = useMediaState('fullscreen', playerRef);
    const paused = useMediaState('paused', playerRef);
    const isFull = fullscreen || theater;

    // 清单直连：先让浏览器直接请求原始 m3u8，失败后改用服务器代理地址（src）。
    // 回退只换播放器的地址，不经过页面的换源逻辑，对用户透明。
    const directUrl = useMemo(() => resolveDirectManifestUrl(src), [src]);
    const [proxiedSrc, setProxiedSrc] = useState<string | null>(null);
    const directActive =
      !props.forceProxy && Boolean(directUrl) && proxiedSrc !== src;
    const directState = useRef({ active: false, url: '' });
    directState.current = { active: directActive, url: directUrl || '' };
    const effectiveSrc = directActive && directUrl ? directUrl : src;

    // Only real playback opts in. Probe requests and direct CDN URLs stay untouched.
    const playback = useMemo(() => {
      if (!effectiveSrc || typeof window === 'undefined') return;
      try {
        const url = new URL(effectiveSrc, window.location.href);
        if (
          url.origin !== window.location.origin ||
          url.pathname !== '/api/proxy/m3u8-filter'
        )
          return;
        const token = Array.from(
          crypto.getRandomValues(new Uint8Array(16)),
          (byte) => byte.toString(16).padStart(2, '0'),
        ).join('');
        url.searchParams.set('pf', token);
        return { url: url.toString(), token };
      } catch {
        return;
      }
    }, [effectiveSrc]);
    useEffect(() => {
      if (!playback) return;
      return () => {
        void fetch('/api/proxy/m3u8-asset?pf=' + playback.token, {
          method: 'DELETE',
          keepalive: true,
        }).catch(() => undefined);
      };
    }, [playback]);
    const source = useMemo(
      () =>
        effectiveSrc
          ? {
              src: playback?.url ?? effectiveSrc,
              // 直连和代理均使用原始地址判断媒体类型
              type: isLikelyHlsUrl(src)
                ? ('application/x-mpegurl' as const)
                : ('video/mp4' as const),
            }
          : undefined,
      [effectiveSrc, playback, src],
    );

    // 起播源确定后提前建立到清单主机的连接（首个分片主机在清单加载后处理）
    useEffect(() => {
      preconnectManifest(src);
    }, [src]);

    // ---------- 控件自动隐藏 ----------
    const showUI = useCallback(() => {
      const stage = stageRef.current;
      if (!stage) return;
      stage.dataset.ui = 'shown';
      if (hideTimer.current) clearTimeout(hideTimer.current);
      hideTimer.current = setTimeout(() => {
        if (!playerRef.current?.state.paused && !openPanelRef.current) {
          stage.dataset.ui = 'hidden';
        }
      }, AUTO_HIDE_MS);
    }, []);

    const toggleUI = useCallback(() => {
      const stage = stageRef.current;
      if (!stage) return;
      if (stage.dataset.ui === 'hidden') showUI();
      else stage.dataset.ui = 'hidden';
    }, [showUI]);

    useEffect(() => {
      if (paused) showUI();
    }, [paused, showUI]);

    useEffect(
      () => () => {
        if (hideTimer.current) clearTimeout(hideTimer.current);
        if (resumeTimer.current) clearTimeout(resumeTimer.current);
      },
      [],
    );

    // ---------- 面板 ----------
    const closePanels = useCallback(() => setOpenPanel(null), []);
    const togglePanel = useCallback(
      (panel: PlayerPanel) => {
        setOpenPanel((prev) => (prev === panel ? null : panel));
        showUI();
      },
      [showUI],
    );

    useEffect(() => {
      if (!openPanel) return;
      const onPointerDown = (e: MouseEvent) => {
        const target = e.target as Element | null;
        if (!target?.closest?.('.dp-panel, .dp-drawer, [data-panel-btn]')) {
          setOpenPanel(null);
        }
      };
      document.addEventListener('pointerdown', onPointerDown);
      return () => document.removeEventListener('pointerdown', onPointerDown);
    }, [openPanel]);

    // ---------- 全屏 / 网页全屏 ----------
    const toggleTheater = useCallback((force?: boolean) => {
      const next = force ?? !theaterRef.current;
      setTheater(next);
      lockLandscape(false);
    }, []);

    const toggleFullscreen = useCallback(() => {
      const player = playerRef.current;
      if (!player) return;
      if (player.state.fullscreen) {
        player.exitFullscreen();
        return;
      }
      if (theaterRef.current && canUseElementFullscreen()) {
        // 网页全屏下再按全屏，进入真正的全屏
        player.enterFullscreen();
        return;
      }
      if (!canUseElementFullscreen()) {
        // iPhone 不支持元素全屏：用网页全屏代替，并尽量锁定横屏，
        // 这样自定义控件和弹幕在全屏时仍然可见
        const next = !theaterRef.current;
        setTheater(next);
        lockLandscape(next);
        return;
      }
      player.enterFullscreen();
    }, []);

    useEffect(() => {
      if (!theater) return;
      const prev = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = prev;
      };
    }, [theater]);

    const togglePlay = useCallback(() => {
      const player = playerRef.current;
      if (!player) return;
      if (player.state.paused) player.play().catch(() => {});
      else player.pause();
    }, []);

    // Only explicit controls use this path. Resume and automatic skips use
    // the imperative handle and produce the same native seeking/seeked events.
    const seekByUser = useCallback((time: number) => {
      const player = playerRef.current;
      const duration = mediaDuration(player);
      if (!player || !Number.isFinite(time) || !(duration > 0)) return;
      const target = Math.max(0, Math.min(time, duration));
      latest.current.onUserSeek?.(target);
      setResumeText(null);
      player.currentTime = target;
    }, []);

    // ---------- 换源时重置每集状态 ----------
    useEffect(() => {
      nextFlow.current = { shown: false, dismissed: false };
      setResumeText(null);
    }, [src]);

    // ---------- 键盘快捷键（页面级的 Alt+方向键换集不在这里处理） ----------
    useEffect(() => {
      const adjustVolume = (delta: number) => {
        const player = playerRef.current;
        if (!player) return;
        const v = Math.min(
          1,
          Math.max(0, Math.round((player.volume + delta) * 100) / 100),
        );
        player.volume = v;
        if (delta > 0) player.muted = false;
        hudRef.current?.show(<HudBar label='音量' value={v} />);
      };

      const onKeyDown = (e: KeyboardEvent) => {
        const player = playerRef.current;
        const target = e.target as HTMLElement | null;
        if (!player) return;
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        if (
          target?.closest?.('input, textarea, select, dialog[open]') &&
          (target as HTMLInputElement).type !== 'range'
        ) {
          return;
        }
        // 滑块自己处理方向键
        if (
          (target as HTMLInputElement | null)?.type === 'range' &&
          e.key.startsWith('Arrow')
        ) {
          return;
        }

        const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
        const actions: Record<string, () => void> = {
          ' ': togglePlay,
          k: togglePlay,
          ArrowLeft: () => {
            seekByUser(player.currentTime - KEY_SEEK_STEP);
            hudRef.current?.show(`« ${KEY_SEEK_STEP} 秒`);
          },
          ArrowRight: () => {
            seekByUser(player.currentTime + KEY_SEEK_STEP);
            hudRef.current?.show(`${KEY_SEEK_STEP} 秒 »`);
          },
          ArrowUp: () => adjustVolume(KEY_VOLUME_STEP),
          ArrowDown: () => adjustVolume(-KEY_VOLUME_STEP),
          f: toggleFullscreen,
          t: () => toggleTheater(),
          m: () => {
            player.muted = !player.muted;
          },
          n: () => {
            const { hasNext: next, onNext } = latest.current;
            if (next) onNext?.();
          },
          ']': () => {
            const r = stepRate(PLAYBACK_RATES, player.playbackRate, 1);
            player.playbackRate = r;
            hudRef.current?.show(`${r}x 倍速`);
          },
          '[': () => {
            const r = stepRate(PLAYBACK_RATES, player.playbackRate, -1);
            player.playbackRate = r;
            hudRef.current?.show(`${r}x 倍速`);
          },
          '?': () => setShortcutsOpen((open) => !open),
          Escape: () => {
            setOpenPanel(null);
            setShortcutsOpen(false);
            if (theaterRef.current) toggleTheater(false);
          },
        };
        const action = actions[key];
        if (!action) return;
        e.preventDefault();
        action();
        showUI();
      };

      // 焦点停在控制按钮上时，空格不应再触发按钮点击
      const onKeyUp = (e: KeyboardEvent) => {
        if (e.key === ' ' && stageRef.current?.contains(e.target as Node)) {
          e.preventDefault();
        }
      };

      document.addEventListener('keydown', onKeyDown);
      document.addEventListener('keyup', onKeyUp);
      return () => {
        document.removeEventListener('keydown', onKeyDown);
        document.removeEventListener('keyup', onKeyUp);
      };
    }, [seekByUser, showUI, toggleFullscreen, togglePlay, toggleTheater]);

    const isFullNow = useCallback(
      () => Boolean(playerRef.current?.state.fullscreen) || theaterRef.current,
      [],
    );

    // ---------- 对外接口 ----------
    useImperativeHandle(
      ref,
      () => ({
        get currentTime() {
          return playerRef.current?.currentTime ?? 0;
        },
        set currentTime(value: number) {
          if (playerRef.current) playerRef.current.currentTime = value;
        },
        get duration() {
          return mediaDuration(playerRef.current);
        },
        get paused() {
          return playerRef.current?.paused ?? true;
        },
        get volume() {
          return playerRef.current?.volume ?? 1;
        },
        set volume(value: number) {
          if (playerRef.current) playerRef.current.volume = value;
        },
        get playbackRate() {
          return playerRef.current?.playbackRate ?? 1;
        },
        set playbackRate(value: number) {
          if (playerRef.current) playerRef.current.playbackRate = value;
        },
        get video() {
          const provider = playerRef.current?.provider as {
            video?: HTMLVideoElement;
          } | null;
          return provider?.video ?? null;
        },
        get hls() {
          const provider = playerRef.current?.provider;
          return provider && isHLSProvider(provider) ? provider.instance : null;
        },
        get fullscreen() {
          return isFullNow();
        },
        play: () => playerRef.current?.play() ?? Promise.resolve(),
        pause: () => {
          playerRef.current?.pause();
        },
        toggle: togglePlay,
        notice: (message: string) => hudRef.current?.show(message, 1800),
        showResumeNotice: (seconds: number) => {
          setResumeText(`已从 ${formatPlayerTime(seconds)} 继续播放`);
          if (resumeTimer.current) clearTimeout(resumeTimer.current);
          resumeTimer.current = setTimeout(
            () => setResumeText(null),
            RESUME_TOAST_MS,
          );
        },
        enterFullscreen: () => {
          if (!isFullNow()) toggleFullscreen();
        },
        exitFullscreen: () => {
          if (isFullNow()) toggleFullscreen();
        },
      }),
      [togglePlay, toggleFullscreen, isFullNow],
    );

    // ---------- 提供给子组件的状态 ----------
    const ui = useMemo(
      () => ({
        isFull,
        theater,
        locked,
        setLocked,
        openPanel,
        togglePanel,
        closePanels,
        showUI,
        toggleUI,
        toggleTheater,
        toggleFullscreen,
        togglePlay,
        seekByUser,
        hud: hudRef,
        shortcutsOpen,
        setShortcutsOpen,
      }),
      [
        isFull,
        theater,
        locked,
        openPanel,
        togglePanel,
        closePanels,
        showUI,
        toggleUI,
        toggleTheater,
        toggleFullscreen,
        togglePlay,
        seekByUser,
        shortcutsOpen,
      ],
    );

    // ---------- 播放器事件 ----------
    const onProviderChange = (provider: MediaProviderAdapter | null) => {
      prepareVideoElement(provider);
      if (!provider || !isHLSProvider(provider)) return;

      provider.library = Hls;
      provider.config = {
        debug: false,
        autoStartLoad: true,
        enableWorker: true, // WebWorker 解码，降低主线程压力
        lowLatencyMode: false, // 点播场景关闭 LL-HLS，减少小分片调度抖动
        ...getHlsBufferConfig(),
        ...getHlsStabilityConfig(),
        loader: createAdFilterLoader(
          Hls,
          () => latest.current.getBlockAd?.() ?? true,
          {
            isDirectActive: () => directState.current.active,
            getDirectAttempt: () => latest.current.src,
            onDirectFailure: () => {
              const { active, url } = directState.current;
              if (!active) return;
              directState.current = { active: false, url };
              markDirectManifestFailed(url);
              setProxiedSrc(latest.current.src);
              latest.current.onDirectFallback?.();
            },
          },
        ),
      };
      provider.onInstance((hls) => {
        latest.current.onHlsInstance?.(hls);
        hls.on(Hls.Events.LEVEL_LOADED, (_event, data) =>
          preconnectUrl(data?.details?.fragments?.[0]?.url),
        );
      });
    };

    const handleEnded = () => {
      const current = latest.current;
      current.onEnded?.();
      // 下一集卡片出现过且用户没有取消，播完自动进入下一集
      if (
        current.hasNext &&
        nextFlow.current.shown &&
        !nextFlow.current.dismissed
      ) {
        (current.onAutoNext || current.onNext)?.();
      }
    };

    return (
      <PlayerUiProvider value={ui}>
        <div
          ref={stageRef}
          className={`dp-stage${className ? ` ${className}` : ''}`}
          data-ui='shown'
          data-fill={fill ? '' : undefined}
          data-fit={videoFit !== 'contain' ? videoFit : undefined}
          data-theater={theater ? '' : undefined}
          data-full={isFull ? '' : undefined}
          data-locked={locked ? '' : undefined}
          onPointerMove={(e) => {
            if (e.pointerType === 'mouse') showUI();
          }}
          onPointerLeave={(e) => {
            const stage = stageRef.current;
            if (
              e.pointerType === 'mouse' &&
              stage &&
              !playerRef.current?.state.paused &&
              !openPanelRef.current
            ) {
              stage.dataset.ui = 'hidden';
            }
          }}
        >
          <MediaPlayer
            ref={playerRef}
            className='dp-player'
            src={source}
            title={title}
            playsInline
            keyDisabled
            logLevel='silent'
            load='eager'
            autoPlay={autoPlay}
            fullscreenOrientation='landscape'
            onProviderChange={onProviderChange}
            onProviderSetup={(provider) => {
              prepareVideoElement(provider);
              latest.current.onReady?.();
            }}
            onSourceChange={() =>
              prepareVideoElement(playerRef.current?.provider ?? null)
            }
            onLoadedMetadata={() => {
              const video = (
                playerRef.current?.provider as {
                  video?: HTMLVideoElement;
                } | null
              )?.video;
              if (video?.videoWidth && video?.videoHeight) {
                latest.current.onVideoResize?.(
                  video.videoWidth,
                  video.videoHeight,
                );
              }
            }}
            onLoadedData={() => {
              const video = (
                playerRef.current?.provider as {
                  video?: HTMLVideoElement;
                } | null
              )?.video;
              if (video?.videoWidth && video?.videoHeight) {
                latest.current.onVideoResize?.(
                  video.videoWidth,
                  video.videoHeight,
                );
              }
              latest.current.onLoadedData?.();
            }}
            onCanPlay={() => latest.current.onCanPlay?.()}
            onPlaying={() => latest.current.onPlaying?.()}
            onPlay={() => latest.current.onPlay?.()}
            onPause={() => latest.current.onPause?.()}
            onEnded={handleEnded}
            onError={(detail) =>
              latest.current.onError?.({
                message: detail?.message || '',
                code: detail?.code,
              })
            }
            onSeeked={(time) => latest.current.onSeeked?.(time)}
            onTimeUpdate={(detail) =>
              latest.current.onTimeUpdate?.(
                detail.currentTime,
                mediaDuration(playerRef.current),
              )
            }
            onRateChange={(rate) => latest.current.onRateChange?.(rate)}
            onVolumeChange={(detail) =>
              latest.current.onVolumeChange?.(detail.volume)
            }
          >
            <MediaProvider />
            {poster ? (
              <Poster className='dp-poster' src={poster} alt='' />
            ) : null}

            <PlayerGestures />
            <PlayerHud ref={hudRef} />
            <LoadingOverlay forcedText={loadingText} />
            <CenterPlay />
            {resumeText ? (
              <ResumeToast text={resumeText} onRestart={() => seekByUser(0)} />
            ) : null}
            {sourceHint ? (
              <SourceHintToast
                text={sourceHint.text}
                onSwitch={sourceHint.onSwitch}
                onDismiss={sourceHint.onDismiss}
              />
            ) : null}
            {introEnd > 0 ? <SkipIntroChip introEnd={introEnd} /> : null}
            <NextEpisodeCard
              hasNext={hasNext}
              nextTitle={nextTitle}
              flow={nextFlow}
              onNext={() => latest.current.onNext?.()}
            />
            <LockButton />
            <PlayerControls
              title={title}
              introEnd={introEnd}
              hasNext={hasNext}
              onNext={props.onNext}
              episodes={episodes}
              onOpenEpisodes={props.onOpenEpisodes}
              settingItems={settingItems}
              audioTracks={audioTracks}
              audioTrackSwitching={audioTrackSwitching}
              onAudioTrackSelect={props.onAudioTrackSelect}
              cast={cast}
            />
            {topRightSlot}
            <ErrorOverlay onSwitchSource={props.onSwitchSource} />
            <ShortcutsModal />
          </MediaPlayer>
        </div>
      </PlayerUiProvider>
    );
  },
);

export default DecoPlayer;
export type { DecoPlayerHandle, DecoPlayerProps } from './types';
