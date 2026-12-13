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
const DEFAULT_TRIAL_QUERIES = ['流浪地球', '狂飙', '甄嬛传', '你好'];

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
  const [batchProgress, setBatchProgress] = useState<{
    current: number;
    total: number;
    name: string;
  } | null>(null);
  const [batchResults, setBatchResults] = useState<
    { key: string; name: string; ok: boolean; detail: string }[]
  >([]);
  const element = useRef<HTMLVideoElement>(null);
  const controller = useRef<AbortController | undefined>(undefined);
  const batchController = useRef<AbortController | undefined>(undefined);
  const streamResolver = useRef<
    ((result: { ok: boolean; detail: string }) => void) | undefined
  >(undefined);
  const transaction = useRef('');
  const candidate = candidates.find((item) => item.key === key);
  const pendingCandidates = candidates.filter(
    (item) => !item.canPromote && !tvboxAdmissionCurrent(item, Date.now()),
  );
  const batchRunning = batchProgress !== null;

  function cancel() {
    batchController.current?.abort();
    batchController.current = undefined;
    const resolveStream = streamResolver.current;
    streamResolver.current = undefined;
    resolveStream?.({ ok: false, detail: '已取消' });
    setBatchProgress(null);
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
      batchController.current?.abort();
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
      if (streamResolver.current) {
        const resolveStream = streamResolver.current;
        streamResolver.current = undefined;
        setStream(undefined);
        resolveStream({ ok: true, detail: '试播通过，已登记实际播放观测' });
        return;
      }
      setMessage(
        '试播通过，已登记实际播放观测。候选继续按现有规则测活和晋升。',
      );
      await refreshConfig();
    })()
      .catch((error: Error) => {
        if (streamResolver.current) {
          const resolveStream = streamResolver.current;
          streamResolver.current = undefined;
          setStream(undefined);
          resolveStream({ ok: false, detail: error.message || '试播失败' });
          return;
        }
        if (lifetime.signal.reason?.name !== 'AbortError')
          setMessage(`试播失败 · ${error.message}`);
      })
      .finally(() => {
        if (
          !batchController.current &&
          lifetime.signal.reason?.name !== 'AbortError'
        ) {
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

  async function runBatchTrial() {
    if (busy || stream || batchController.current || !pendingCandidates.length)
      return;
    const targets = [...pendingCandidates];
    const batch = new AbortController();
    batchController.current = batch;
    setVideos([]);
    setEpisodes([]);
    setBatchResults([]);
    setMessage('');
    const customQuery = query.trim();
    const queries = customQuery
      ? [
          customQuery,
          ...DEFAULT_TRIAL_QUERIES.filter((item) => item !== customQuery),
        ]
      : DEFAULT_TRIAL_QUERIES;
    const results: {
      key: string;
      name: string;
      ok: boolean;
      detail: string;
    }[] = [];
    try {
      for (let index = 0; index < targets.length; index += 1) {
        if (batch.signal.aborted) break;
        const item = targets[index];
        setKey(item.key);
        setBatchProgress({
          current: index + 1,
          total: targets.length,
          name: item.name,
        });
        let currentId = '';
        let committed = false;
        try {
          let foundVideos: Choice[] = [];
          let lastError = '未搜到可试播影片';
          for (const keyword of queries) {
            batch.signal.throwIfAborted();
            try {
              const searched = await post(
                { action: 'search', key: item.key, query: keyword },
                batch.signal,
              );
              if (searched.id && searched.videos?.length) {
                currentId = searched.id;
                transaction.current = currentId;
                foundVideos = searched.videos;
                break;
              }
            } catch (error) {
              if (batch.signal.aborted) throw error;
              lastError =
                error instanceof Error ? error.message : '搜索试播影片失败';
            }
          }
          if (!currentId || !foundVideos.length) throw new Error(lastError);

          let foundEpisodes: string[] = [];
          for (const videoChoice of foundVideos.slice(0, 3)) {
            batch.signal.throwIfAborted();
            try {
              const detailed = await post(
                { action: 'detail', id: currentId, video: videoChoice.key },
                batch.signal,
              );
              if (detailed.episodes?.length) {
                foundEpisodes = detailed.episodes;
                break;
              }
            } catch (error) {
              if (batch.signal.aborted) throw error;
              lastError =
                error instanceof Error ? error.message : '读取试播详情失败';
            }
          }
          if (!foundEpisodes.length) throw new Error(lastError);

          let started: TrialReply | undefined;
          const maxEpisodeAttempts = Math.min(foundEpisodes.length, 2);
          for (let ep = 0; ep < maxEpisodeAttempts; ep += 1) {
            batch.signal.throwIfAborted();
            try {
              const reply = await post(
                { action: 'start', id: currentId, episode: ep },
                batch.signal,
              );
              if (reply.media) {
                started = reply;
                break;
              }
            } catch (error) {
              if (batch.signal.aborted) throw error;
              lastError =
                error instanceof Error ? error.message : '解析试播媒体失败';
            }
          }
          if (!started?.media) throw new Error(lastError);

          const mediaUrl = started.media;
          const isHls = Boolean(started.hls);
          const outcome = await new Promise<{ ok: boolean; detail: string }>(
            (resolve) => {
              const onAbort = () => {
                streamResolver.current = undefined;
                resolve({ ok: false, detail: '已取消' });
              };
              if (batch.signal.aborted) {
                onAbort();
                return;
              }
              batch.signal.addEventListener('abort', onAbort, { once: true });
              streamResolver.current = (result) => {
                batch.signal.removeEventListener('abort', onAbort);
                resolve(result);
              };
              setStream({ url: mediaUrl, hls: isHls, id: currentId });
            },
          );
          committed = outcome.ok;
          results.push({
            key: item.key,
            name: item.name,
            ok: outcome.ok,
            detail: outcome.detail,
          });
          setBatchResults([...results]);
          if (outcome.ok) await refreshConfig().catch(() => undefined);
        } catch (error) {
          if (batch.signal.aborted) break;
          results.push({
            key: item.key,
            name: item.name,
            ok: false,
            detail: error instanceof Error ? error.message : '试播失败',
          });
          setBatchResults([...results]);
        } finally {
          if (currentId && !committed) {
            void post({ action: 'cancel', id: currentId }).catch(
              () => undefined,
            );
          }
          if (transaction.current === currentId) transaction.current = '';
        }
      }
    } finally {
      const aborted = batch.signal.aborted;
      batchController.current = undefined;
      streamResolver.current = undefined;
      setBatchProgress(null);
      setStream(undefined);
      if (!aborted) {
        const passed = results.filter((entry) => entry.ok).length;
        const failed = results.length - passed;
        setMessage(
          `批量试播完成：通过 ${passed} 条，失败 ${failed} 条。通过的候选等待健康复核后即可晋升。`,
        );
        await refreshConfig().catch(() => undefined);
      }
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
          if (busy || batchRunning || stream) return;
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
          disabled={busy || batchRunning || Boolean(stream)}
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
          placeholder='关键词（批量试播留空自动尝试热门片名）'
          value={query}
          disabled={batchRunning}
          onChange={(event) => setQuery(event.target.value)}
          className='rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1'
        />
        <button
          className={button}
          disabled={!candidate || busy || batchRunning || Boolean(stream)}
        >
          搜索试播影片
        </button>
        {pendingCandidates.length > 0 && (
          <button
            type='button'
            className={button}
            disabled={busy || batchRunning || Boolean(stream)}
            onClick={() => void runBatchTrial()}
          >
            一键试播全部待测（{pendingCandidates.length} 条）
          </button>
        )}
      </form>
      {batchProgress && (
        <div className='flex flex-wrap items-center gap-2 text-xs text-[var(--ink-secondary)]'>
          <span role='status'>
            正在批量试播（{batchProgress.current}/{batchProgress.total}）：
            {batchProgress.name}
          </span>
          {!stream && (
            <button
              type='button'
              className={button}
              onClick={() => {
                cancel();
                setMessage('批量试播已取消');
              }}
            >
              取消批量试播
            </button>
          )}
        </div>
      )}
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
      {batchResults.length > 0 && (
        <ul className='space-y-1 text-xs'>
          {batchResults.map((entry) => (
            <li
              key={entry.key}
              className={
                entry.ok ? 'text-emerald-500' : 'text-[var(--ink-secondary)]'
              }
            >
              {entry.name} · {entry.ok ? '通过' : '失败'} · {entry.detail}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
