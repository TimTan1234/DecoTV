import { type NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';

import { authorizeTvboxOwner, readInput } from './admin';
import { sha256 } from './parser';
import {
  observeTrial,
  TRIAL_OBSERVATION_MS,
  TRIAL_TIMEOUT_MS,
  type TrialSample,
  validTrialSample,
} from './playback-evidence';
import { TvboxRequestError } from './snapshots';
import type { AdminConfig } from '../admin.types';
import { persistAdminConfigMutation } from '../admin-config-mutation';
import { getConfig, toApiSite } from '../config';
import { getDetailFromApi, searchFromApi } from '../downstream';
import { resolveExternalPlaybackUrl } from '../playback-url-resolver';
import { fetchPublicHttp } from '../public-http';
import { normalizeSourcePoolConfig } from '../source-heartbeat';
import { activeSourceOwners } from '../source-pool-model';
import { SOURCE_POOL_POLICY } from '../source-pool-policy';

const ACTION_TTL = 120_000;
const TRIAL_LIMIT = 16;
const ASSET_LIMIT = 384;
const TRIAL_BYTE_LIMIT = 96 * 1024 * 1024;
const noStore = { 'Cache-Control': 'private, no-store' };
const json = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: noStore });
const reject = (status: number, message: string) =>
  new TvboxRequestError('trial', status, message);
const expired = () => reject(410, '试播事务已失效，请重新开始');

type Asset = { url: string; manifest: boolean };
type Trial = {
  actor: string;
  key: string;
  endpointId: string;
  revision: number;
  bindings: string;
  expires: number;
  videos: Map<string, string>;
  sample?: { id: string; episodes: string[] };
  episode?: number;
  playbackStarted?: number;
  mediaServed?: boolean;
  assets: Map<string, Asset>;
  assetRequests: number;
  assetBytes: number;
  observations: (TrialSample & { at: number })[];
  committed?: boolean;
  busy?: boolean;
};

const globalTrials = globalThis as typeof globalThis & {
  decotvTrials?: Map<string, Trial>;
};
const trials = (globalTrials.decotvTrials ??= new Map<string, Trial>());

function authorize(request: NextRequest) {
  const { auth } = authorizeTvboxOwner(request);
  if (auth.isLocalMode) throw reject(403, '候选源试播需要数据库存储模式');
  const cookie = request.cookies.get('auth');
  if (!cookie) throw reject(403, '需要站长会话');
  return sha256(cookie.value);
}

function approved(config: AdminConfig, key: string) {
  const candidate = config.SourcePool?.find((item) => item.key === key);
  if (
    !candidate ||
    candidate.disabled ||
    !candidate.endpointId ||
    !candidate.endpointRevision
  )
    throw reject(403, '只允许试播已批准且处于活动池的候选');
  const owners = activeSourceOwners(
    candidate,
    normalizeSourcePoolConfig(config.SourcePoolConfig),
    true,
  ).filter((sub) => sub.format === 'tvbox');
  if (!owners.length) throw reject(403, '候选没有启用的 TVBox 批准记录');
  return {
    candidate,
    endpointId: candidate.endpointId,
    endpointRevision: candidate.endpointRevision,
    bindings: JSON.stringify(
      owners.map((sub) => [sub.subscriptionId, sub.revision]).sort(),
    ),
  };
}

function ensureCurrent(config: AdminConfig, trial: Trial) {
  let current;
  try {
    current = approved(config, trial.key);
  } catch {
    throw expired();
  }
  if (
    trial.expires <= Date.now() ||
    trial.endpointId !== current.candidate.endpointId ||
    trial.revision !== current.candidate.endpointRevision ||
    trial.bindings !== current.bindings
  )
    throw expired();
  return current.candidate;
}

function assetPath(id: string, trial: Trial, url: string, manifest = false) {
  const parsed = new URL(url);
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  )
    throw reject(422, '试播包含无效媒体地址');
  const token = sha256(JSON.stringify([parsed.href, manifest])).slice(0, 32);
  if (trial.assets.size >= ASSET_LIMIT && !trial.assets.has(token))
    throw reject(422, '试播媒体资源超限');
  trial.assets.set(token, { url: parsed.href, manifest });
  return '/api/admin/tvbox/trial/media?' + new URLSearchParams({ id, token });
}

function getTrial(id: unknown, actor: string) {
  const trial = typeof id === 'string' ? trials.get(id) : undefined;
  if (!trial || trial.actor !== actor || trial.expires <= Date.now())
    throw expired();
  return trial;
}

function failure(error: unknown) {
  if (error instanceof TvboxRequestError)
    return json({ error: error.message }, error.status);
  if (error instanceof Error && error.message.includes('版本冲突'))
    return json({ error: '配置已经变更，请重新试播' }, 409);
  return json({ error: '试播请求失败或媒体不可用' }, 422);
}

export async function handleTrial(request: NextRequest) {
  try {
    const actor = authorize(request);
    const body = await readInput(request);
    const config = await getConfig();
    const { action } = body;
    const network = {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(12000)]),
      lane: 'subscription' as const,
    };
    if (action === 'search') {
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      if (typeof body.key !== 'string' || !query || query.length > 80)
        throw reject(400, '填写影片搜索关键词');
      const { candidate, bindings, endpointId, endpointRevision } = approved(
        config,
        body.key,
      );
      for (const [id, entry] of trials)
        if (entry.expires <= Date.now()) trials.delete(id);
      if (trials.size >= TRIAL_LIMIT)
        throw reject(429, '试播事务已满，请稍后重试');
      const id = randomUUID();
      const trial: Trial = {
        actor,
        key: candidate.key,
        endpointId,
        revision: endpointRevision,
        bindings,
        expires: Date.now() + ACTION_TTL,
        videos: new Map(),
        assets: new Map(),
        assetRequests: 0,
        assetBytes: 0,
        observations: [],
      };
      trials.set(id, trial);
      try {
        const rows = await searchFromApi(
          {
            ...toApiSite(candidate),
            detail: undefined,
            requestPolicy: 'public',
          },
          query,
          {
            ...network,
            includeUnplayable: true,
            skipCache: true,
            firstPageOnly: true,
          },
        );
        ensureCurrent(await getConfig(), trial);
        request.signal.throwIfAborted();
        const videos = rows.slice(0, 20).map((video) => {
          const key = sha256(video.id);
          trial.videos.set(key, video.id);
          return { key, title: video.title };
        });
        if (!videos.length)
          throw reject(422, '搜索没有返回可选影片，请更换关键词');
        return json({ id, videos });
      } catch (error) {
        trials.delete(id);
        throw error;
      }
    }

    const trial = getTrial(body.id, actor);
    const candidate = ensureCurrent(config, trial);
    const id = body.id as string;
    if (trial.busy) throw reject(409, '试播操作处理中');
    if (action === 'cancel') {
      trials.delete(id);
      return json({ ok: true });
    }
    if (trial.committed && action === 'commit') return json({ ok: true });
    trial.busy = true;
    try {
      if (action === 'detail' && !trial.playbackStarted) {
        const videoId =
          typeof body.video === 'string'
            ? trial.videos.get(body.video)
            : undefined;
        if (!videoId) throw reject(400, '影片不属于试播搜索结果');
        const detail = await getDetailFromApi(
          {
            ...toApiSite(candidate),
            detail: undefined,
            requestPolicy: 'public',
          },
          videoId,
          { ...network, exactId: true },
        );
        ensureCurrent(await getConfig(), trial);
        trial.sample = { id: videoId, episodes: detail.episodes.slice(0, 200) };
        return json({
          episodes: trial.sample.episodes.map(
            (_, index) =>
              detail.episodes_titles?.[index] || `第 ${index + 1} 集`,
          ),
        });
      }
      if (action === 'start' && !trial.playbackStarted) {
        const index = Number.isSafeInteger(body.episode)
          ? (body.episode as number)
          : -1;
        const episode = trial.sample?.episodes[index];
        if (!episode) throw reject(400, '剧集不属于试播详情');
        const resolution = await resolveExternalPlaybackUrl(episode, network);
        ensureCurrent(await getConfig(), trial);
        request.signal.throwIfAborted();
        const hls = resolution.mediaType === 'hls';
        if (!hls && resolution.mediaType !== 'file')
          throw reject(422, '试播未取得 HLS 或视频文件');
        const media = assetPath(id, trial, resolution.resolvedUrl, hls);
        trial.episode = index;
        trial.playbackStarted = Date.now();
        trial.expires = trial.playbackStarted + TRIAL_TIMEOUT_MS;
        return json({ media, hls });
      }
      if (action === 'observe' && trial.playbackStarted && !trial.committed) {
        if (
          !trial.mediaServed ||
          !validTrialSample(body.sample) ||
          trial.observations.length >= 6 ||
          !observeTrial(trial.observations, body.sample, Date.now())
        )
          throw reject(422, '播放观测未连续推进，请重新试播');
        return json({ ok: true });
      }
      if (action === 'commit' && trial.sample && trial.episode !== undefined) {
        const first = trial.observations[0];
        const last = trial.observations.at(-1);
        if (
          !first ||
          !last ||
          trial.observations.length < 3 ||
          last.at - first.at < TRIAL_OBSERVATION_MS ||
          Date.now() - last.at > 4500
        )
          throw reject(422, '连续播放观测不足');
        const now = Date.now();
        const verifiedAt = new Date(now).toISOString();
        candidate.tvboxPlaybackEvidence = {
          candidateKey: trial.key,
          result: 'passed',
          endpointId: trial.endpointId,
          endpointRevision: trial.revision,
          transactionId: id,
          actor,
          videoId: trial.sample.id,
          episode: trial.episode,
          verifiedAt,
          expiresAt: new Date(
            now + SOURCE_POOL_POLICY.evidenceMs,
          ).toISOString(),
          observedMs: last.at - first.at,
          advancedSeconds: last.time - first.time,
          decodedFrames:
            last.frames !== null && first.frames !== null
              ? last.frames - first.frames
              : undefined,
        };
        candidate.tvboxPlaybackVerifiedAt = verifiedAt;
        candidate.lastPlaybackAt = verifiedAt;
        candidate.playbackStatus = 'passed';
        candidate.consecutiveValid = 0;
        candidate.nextProbeAt = verifiedAt;
        request.signal.throwIfAborted();
        await persistAdminConfigMutation(config);
        trial.committed = true;
        return json({ ok: true });
      }
      throw reject(400, '当前试播状态不允许该操作');
    } finally {
      trial.busy = false;
    }
  } catch (error) {
    return failure(error);
  }
}

function rewriteManifest(text: string, url: string, id: string, trial: Trial) {
  if (!text.trimStart().startsWith('#EXTM3U'))
    throw reject(422, '无效 HLS 清单');
  let variant = false;
  return text
    .split(/\r?\n/)
    .map((raw) => {
      const line = raw.trim();
      if (!line) return line;
      const rewrite = (value: string, manifest: boolean) =>
        assetPath(id, trial, new URL(value, url).href, manifest);
      if (!line.startsWith('#')) {
        const result = rewrite(line, variant);
        variant = false;
        return result;
      }
      if (/^#EXT-X-(?:DEFINE|CONTENT-STEERING|SESSION-DATA):/.test(line))
        return '';
      if (line.startsWith('#EXT-X-STREAM-INF:')) variant = true;
      return line.replace(
        /\bURI=("([^"]+)"|([^,\s]+))/g,
        (_, _encoded, quoted, plain) =>
          `URI="${rewrite(quoted || plain, /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT):/.test(line))}"`,
      );
    })
    .join('\n');
}

export async function handleTrialMedia(request: NextRequest) {
  try {
    const actor = authorize(request);
    const id = request.nextUrl.searchParams.get('id') || '';
    const trial = getTrial(id, actor);
    ensureCurrent(await getConfig(), trial);
    const asset = trial.assets.get(
      request.nextUrl.searchParams.get('token') || '',
    );
    if (
      !asset ||
      !trial.playbackStarted ||
      trial.committed ||
      trial.assetRequests >= ASSET_LIMIT ||
      trial.assetBytes >= TRIAL_BYTE_LIMIT
    )
      throw expired();
    trial.assetRequests += 1;
    const range = request.headers.get('range');
    const source = await fetchPublicHttp(asset.url, {
      lane: 'subscription',
      timeoutMs: Math.min(8000, Math.max(1, trial.expires - Date.now())),
      signal: request.signal,
      maxBytes: asset.manifest ? 512 * 1024 : 32 * 1024 * 1024,
      stream: !asset.manifest,
      headers: range ? { range } : undefined,
    });
    if (!source.ok) throw reject(422, '试播媒体上游请求失败');
    const headers = new Headers({
      ...noStore,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Type': asset.manifest
        ? 'application/vnd.apple.mpegurl'
        : 'application/octet-stream',
    });
    if (asset.manifest) {
      return new NextResponse(
        rewriteManifest(
          await source.text(),
          source.url || asset.url,
          id,
          trial,
        ),
        { headers },
      );
    }
    const contentType = source.headers.get('content-type')?.split(';')[0] || '';
    if (
      [
        'video/mp4',
        'video/webm',
        'video/mp2t',
        'audio/mp4',
        'audio/mpeg',
      ].includes(contentType)
    )
      headers.set('Content-Type', contentType);
    for (const key of ['accept-ranges', 'content-range', 'content-length']) {
      const value = source.headers.get(key);
      if (value) headers.set(key, value);
    }
    const body = source.body?.pipeThrough(
      new TransformStream({
        transform(chunk: Uint8Array, controller) {
          trial.assetBytes += chunk.byteLength;
          if (trial.assetBytes > TRIAL_BYTE_LIMIT) {
            controller.error(new Error('试播媒体流量超限'));
            return;
          }
          if (chunk.byteLength && !request.signal.aborted)
            trial.mediaServed = true;
          controller.enqueue(chunk);
        },
      }),
    );
    return new NextResponse(body, { status: source.status, headers });
  } catch (error) {
    return failure(error);
  }
}
