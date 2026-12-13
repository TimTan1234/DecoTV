'use client';

import { useEffect, useRef, useState } from 'react';

import type { PoolCandidate } from '@/lib/admin.types';
import {
  TRIAL_TIMEOUT_MS,
  tvboxAdmissionCurrent,
} from '@/lib/tvbox/playback-evidence';

import { buttonStyles } from './styles';

const endpoint = '/api/admin/tvbox/trial';
const button = `rounded px-2 py-1 ${buttonStyles.secondary}`;

type Choice = { key: string; title: string };
type TrialReply = {
  id?: string;
  videos?: Choice[];
  episodes?: string[];
  media?: string;
  hls?: boolean;
  error?: string;
};

async function post(body: object, signal?: AbortSignal): Promise<TrialReply> {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
    cache: 'no-store',
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || '试播请求失败');
  return result;
}

function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    const cancel = () => {
      window.clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
  });
}

async function observe(
  video: HTMLVideoElement,
  id: string,
  playing: () => boolean,
  signal: AbortSignal,
) {
  const start = performance.now();
  // Require playing and actual video data before the continuous window starts.
  while (!playing() || !video.videoWidth || video.currentTime < 0.1) {
    if (performance.now() - start > 12000) throw new Error('试播起播超时');
    await wait(150, signal);
  }
  const playbackTime = performance.now();
  for (let sample = 0; sample < 4; sample += 1) {
    const delay = playbackTime + sample * 1900 - performance.now();
    if (delay > 0) await wait(delay, signal);
    signal.throwIfAborted();
    if (
      !playing() ||
      video.paused ||
      video.ended ||
      video.error ||
      video.seeking ||
      video.playbackRate !== 1 ||
      video.readyState < video.HAVE_CURRENT_DATA
    )
      throw new Error('试播暂停、停滞或媒体出错');
    const quality = video.getVideoPlaybackQuality?.();
    const frames = quality
      ? Math.max(0, quality.totalVideoFrames - quality.droppedVideoFrames)
      : null;
    await post(
      { action: 'observe', id, sample: { time: video.currentTime, frames } },
      signal,
    );
  }
  await post({ action: 'commit', id }, signal);
}

export default function TvboxTrial({
  candidates,
  enabledSources,
  refreshConfig,
}: {
  candidates: (PoolCandidate & { canPromote?: boolean })[];
  enabledSources: { key: string; name: string }[];
  refreshConfig: () => Promise<void>;
}) {
  const [key, setKey] = useState('');
  const [query, setQuery] = useState('');
  const [videos, setVideos] = useState<Choice[]>([]);
  const [episodes, setEpisodes] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [stream, setStream] = useState<{
    url: string;
    hls: boolean;
    id: string;
  }>();
  const element = useRef<HTMLVideoElement>(null);
  const controller = useRef<AbortController | undefined>(undefined);
  const transaction = useRef('');
  const candidate = candidates.find((item) => item.key === key);

  function cancel() {
    controller.current?.abort();
    setStream(undefined);
    setEpisodes([]);
    setVideos([]);
    const id = transaction.current;
    transaction.current = '';
    if (id) void post({ action: 'cancel', id }).catch(() => undefined);
  }

  useEffect(
    () => () => {
      controller.current?.abort();
      if (transaction.current)
        void post({ action: 'cancel', id: transaction.current }).catch(
          () => undefined,
        );
    },
    [],
  );

  useEffect(() => {
    const video = element.current;
    if (!stream || !video) return;
    const lifetime = new AbortController();
    const signal = AbortSignal.any([
      lifetime.signal,
      AbortSignal.timeout(TRIAL_TIMEOUT_MS),
    ]);
    let player: import('hls.js').default | undefined;
    let playing = false;
    const started = () => {
      playing = true;
    };
    const stopped = () => {
      playing = false;
    };
    const fatal = () => lifetime.abort(new Error('试播媒体出错'));
    video.addEventListener('playing', started);
    video.addEventListener('waiting', stopped);
    video.addEventListener('pause', stopped);
    video.addEventListener('error', fatal);
    void (async () => {
      if (stream.hls) {
        const Hls = (await import('hls.js')).default;
        signal.throwIfAborted();
        if (!Hls.isSupported())
          throw new Error('此浏览器不支持本试播的 HLS 解码');
        player = new Hls({
          maxBufferLength: 8,
          maxMaxBufferLength: 12,
          xhrSetup: (_xhr, url) => {
            const target = new URL(url, location.origin);
            if (
              target.origin !== location.origin ||
              target.pathname !== `${endpoint}/media`
            )
              throw new Error('试播媒体地址超出事务范围');
          },
        });
        player.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) fatal();
        });
        player.attachMedia(video);
        player.loadSource(stream.url);
      } else {
        video.src = stream.url;
      }
      void video.play().catch(() => undefined);
      await observe(video, stream.id, () => playing, signal);
      setMessage(
        '试播通过，已登记实际播放观测。候选继续按现有规则测活和晋升。',
      );
      await refreshConfig();
    })()
      .catch((error: Error) => {
        if (lifetime.signal.reason?.name !== 'AbortError')
          setMessage(`试播失败 · ${error.message}`);
      })
      .finally(() => {
        if (lifetime.signal.reason?.name !== 'AbortError') {
          setStream(undefined);
          setVideos([]);
          setEpisodes([]);
        }
      });
    return () => {
      lifetime.abort();
      player?.destroy();
      video.removeEventListener('playing', started);
      video.removeEventListener('waiting', stopped);
      video.removeEventListener('pause', stopped);
      video.removeEventListener('error', fatal);
      video.removeAttribute('src');
      video.load();
    };
  }, [stream, refreshConfig]);

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (controller.current) return;
    const task = new AbortController();
    controller.current = task;
    setBusy(true);
    setMessage('');
    try {
      await work(task.signal);
    } catch (error) {
      if (!task.signal.aborted)
        setMessage(error instanceof Error ? error.message : '试播失败');
    } finally {
      controller.current = undefined;
      setBusy(false);
    }
  }

  function status(item: PoolCandidate & { canPromote?: boolean }) {
    if (item.canPromote) return '可以参与晋升';
    if (tvboxAdmissionCurrent(item, Date.now()))
      return '试播通过，等待健康复核';
    if (item.tvboxPlaybackEvidence) return '播放证据已过期';
    return '协议已通过，待实际试播';
  }

  return (
    <div className='space-y-2 rounded border border-[var(--border-subtle)] p-2'>
      <p className='font-medium'>TVBox 候选试播</p>
      {enabledSources.map((source) => (
        <p key={source.key} className='text-xs text-[var(--ink-secondary)]'>
          {source.name} · 已正式启用
        </p>
      ))}
      <p className='text-xs text-[var(--ink-secondary)]'>
        请选择启用订阅中的活动候选。试播独立于正常播放记录。
      </p>
      <form
        className='flex flex-wrap items-center gap-2'
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || stream) return;
          cancel();
          void run(async (signal) => {
            const result = await post({ action: 'search', key, query }, signal);
            transaction.current = result.id || '';
            setVideos(result.videos || []);
          });
        }}
      >
        <select
          aria-label='试播候选源'
          value={key}
          disabled={busy || Boolean(stream)}
          onChange={(event) => {
            cancel();
            setMessage('');
            setKey(event.target.value);
          }}
          className='rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1'
        >
          <option value=''>选择候选源</option>
          {candidates.map((item) => (
            <option key={item.key} value={item.key}>
              {item.name} · {status(item)}
            </option>
          ))}
        </select>
        <input
          required
          maxLength={80}
          aria-label='试播影片关键词'
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className='rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1'
        />
        <button
          className={button}
          disabled={!candidate || busy || Boolean(stream)}
        >
          搜索试播影片
        </button>
      </form>
      <div className='flex flex-wrap gap-2'>
        {!stream &&
          videos.map((video) => (
            <button
              key={video.key}
              className={button}
              disabled={busy}
              onClick={() => {
                setEpisodes([]);
                void run(async (signal) => {
                  const result = await post(
                    {
                      action: 'detail',
                      id: transaction.current,
                      video: video.key,
                    },
                    signal,
                  );
                  setEpisodes(result.episodes || []);
                });
              }}
            >
              {video.title}
            </button>
          ))}
        {!stream &&
          episodes.map((episode, index) => (
            <button
              key={index}
              className={button}
              disabled={busy}
              onClick={() => {
                void run(async (signal) => {
                  const id = transaction.current;
                  const result = await post(
                    { action: 'start', id, episode: index },
                    signal,
                  );
                  if (result.media)
                    setStream({
                      url: result.media,
                      hls: Boolean(result.hls),
                      id,
                    });
                });
              }}
            >
              {episode}
            </button>
          ))}
      </div>
      {stream && (
        <div className='space-y-2'>
          <video
            ref={element}
            autoPlay
            playsInline
            muted
            disablePictureInPicture
            className='max-h-64 w-full bg-black'
          />
          <div role='status'>正在试播，等待连续画面与时间推进</div>
          <button
            className={button}
            onClick={() => {
              cancel();
              setMessage('试播已取消');
            }}
          >
            取消试播
          </button>
        </div>
      )}
      {message && <p role='status'>{message}</p>}
    </div>
  );
}
