import {
  generateStorageKey,
  getAllPlayRecords,
  savePlayRecord,
} from '@/lib/db.client';

const requests = new Map<string, Promise<string | null>>();

/** 按片名和年份向服务端要一张替代封面；同一页面里同名只请求一次。 */
export function fetchFallbackCover(
  title: string,
  year?: string,
): Promise<string | null> {
  const params = new URLSearchParams({ title });
  if (year) params.set('year', year);
  const query = params.toString();

  let request = requests.get(query);
  if (!request) {
    request = fetch(`/api/cover/fallback?${query}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) =>
        typeof data?.cover === 'string' && data.cover ? data.cover : null,
      )
      .catch(() => {
        requests.delete(query);
        return null;
      });
    requests.set(query, request);
  }
  return request;
}

/** 把替代封面写回播放记录；只有记录里的 cover 仍是失败的那个时才写，不覆盖别处已更新的封面。 */
export async function writeBackPlayRecordCover(
  source: string,
  id: string,
  failedCover: string,
  cover: string,
): Promise<void> {
  const key = generateStorageKey(source, id);
  const record = (await getAllPlayRecords())[key];
  if (!record || (record.cover || '') !== failedCover) return;
  await savePlayRecord(source, id, { ...record, cover });
}
