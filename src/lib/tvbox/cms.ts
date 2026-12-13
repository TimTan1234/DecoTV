import { publicAddress, record } from './parser';
import type { TvboxStage } from './types';
import {
  buildCmsUrl,
  CMS_MEDIA_PATTERN,
  parseVodPlayUrl,
} from '../cms-protocol';
import { API_CONFIG } from '../config';
import { fetchPublicHttp, resolvePublicTarget } from '../public-http';

export const CMS_VALIDATION_LIMIT = 8;

function video(value: unknown) {
  const item = record(value);
  const id = item?.vod_id;
  if (
    !item ||
    !(
      (typeof id === 'string' && id.trim()) ||
      (typeof id === 'number' && Number.isFinite(id))
    ) ||
    typeof item.vod_name !== 'string' ||
    !item.vod_name.trim()
  )
    return undefined;
  return {
    id: String(id),
    playlist:
      typeof item.vod_play_url === 'string' ? item.vod_play_url : undefined,
  };
}

export async function verifyCms(
  api: string,
  query: string,
  parent: AbortSignal,
  fetcher = fetchPublicHttp,
  checkMedia = resolvePublicTarget,
): Promise<{
  stage: TvboxStage;
  reason: string;
}> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(8000)]);
  const request = async (params: string) => {
    const response = await fetcher(buildCmsUrl(api, params), {
      signal,
      lane: 'subscription',
      timeoutMs: 4500,
      maxBytes: 2 * 1024 * 1024,
      headers: API_CONFIG.search.headers,
    });
    if (!response.ok) return undefined;
    const data = record(await response.json());
    return data && Array.isArray(data.list)
      ? { list: data.list as unknown[], pageCount: Number(data.pagecount) }
      : undefined;
  };
  let stage: TvboxStage = 'protocol-failed';
  try {
    const params = `ac=videolist&wd=${encodeURIComponent(query)}`;
    const search = await request(`${params}&pg=1`);
    if (!search)
      return { stage, reason: '搜索响应缺少 JSON list 或返回 HTTP 错误' };
    const result = search.list.slice(0, 30).map(video).find(Boolean);
    if (!result)
      return { stage, reason: '关键词未返回具有有效影片 ID 和名称的条目' };
    if (search.pageCount > 1 && !(await request(`${params}&pg=2`)))
      return { stage, reason: '声明有多页，第二页未返回 JSON list' };
    stage = 'search-verified';
    for (const action of ['detail', 'videolist']) {
      const details = await request(
        `ac=${action}&ids=${encodeURIComponent(result.id)}`,
      ).catch(() => undefined);
      const detail = details?.list
        .slice(0, 30)
        .map(video)
        .find((item) => item?.id === result.id);
      if (!detail) continue;
      stage = 'detail-verified';
      const episodes = parseVodPlayUrl(detail.playlist).episodes.slice(0, 5);
      for (const episode of episodes) {
        const url = publicAddress(episode);
        if (
          !url ||
          (!CMS_MEDIA_PATTERN.test(url) &&
            !/\/(?:play|vodplay|share|watch|player|video)(?:[/.?_-]|$)/i.test(
              new URL(url).pathname,
            ))
        )
          continue;
        try {
          await checkMedia(url, signal);
          return {
            stage: 'episodes-verified',
            reason: '搜索、详情与集数结构已验证，媒体可访问性和实际播放未验证',
          };
        } catch {
          // Try another episode from the same sampled line.
        }
      }
    }
  } catch {
    // Transport and parsing errors deliberately do not include the raw address or body.
  }
  return {
    stage,
    reason:
      stage === 'detail-verified'
        ? '详情可读取，未找到符合条件的公开媒体或可识别播放页'
        : stage === 'search-verified'
          ? '搜索可用，详情未返回相同影片 ID'
          : 'CMS 请求失败、超时或 JSON 格式异常',
  };
}
