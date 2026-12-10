export interface PlayRecordDedupeShape {
  title: string;
  year: string;
  save_time: number;
}

function isPrivatePlayRecordKey(key: string): boolean {
  if (key.startsWith('private:progress:')) {
    return true;
  }
  const plusIndex = key.indexOf('+');
  const source = plusIndex === -1 ? key : key.slice(0, plusIndex);
  return source === 'private_library' || source.startsWith('private-progress:');
}

export function normalizePlayRecordTitle(title?: string | null): string {
  if (!title) return '';
  return title.trim().replace(/\s+/g, '').toLowerCase();
}

export function normalizePlayRecordYear(year?: string | null): string {
  if (!year) return '';
  const normalized = year.trim().toLowerCase();
  if (
    !normalized ||
    normalized === 'unknown' ||
    normalized === '0' ||
    normalized === 'null' ||
    normalized === 'undefined'
  ) {
    return '';
  }
  return normalized.match(/\d{4}/)?.[0] || '';
}

/**
 * 判断两条播放记录是否指向同一部电影或剧集（忽略空白与大小写；双方均有有效 4 位年份且不同则视为不同作品）。
 */
export function isSamePlayRecordMedia(
  left: { title?: string | null; year?: string | null },
  right: { title?: string | null; year?: string | null },
): boolean {
  const leftTitle = normalizePlayRecordTitle(left.title);
  const rightTitle = normalizePlayRecordTitle(right.title);
  if (!leftTitle || !rightTitle || leftTitle !== rightTitle) {
    return false;
  }

  const leftYear = normalizePlayRecordYear(left.year);
  const rightYear = normalizePlayRecordYear(right.year);
  if (leftYear && rightYear && leftYear !== rightYear) {
    return false;
  }

  return true;
}

/**
 * 找出已有播放记录中与新记录属于同一部作品、但 key 不同的旧记录键列表。
 */
export function findDuplicatePlayRecordKeys<
  T extends { title?: string | null; year?: string | null },
>(records: Record<string, T>, targetKey: string, targetRecord: T): string[] {
  if (isPrivatePlayRecordKey(targetKey)) {
    return [];
  }

  const duplicates: string[] = [];
  for (const [key, existing] of Object.entries(records)) {
    if (key === targetKey || isPrivatePlayRecordKey(key) || !existing) {
      continue;
    }
    if (isSamePlayRecordMedia(existing, targetRecord)) {
      duplicates.push(key);
    }
  }
  return duplicates;
}

/**
 * 对播放记录字典按作品去重，仅保留最后一次保存（save_time 最大）的那条片源记录。
 */
export function dedupePlayRecords<T extends PlayRecordDedupeShape>(
  records: Record<string, T>,
): {
  deduped: Record<string, T>;
  removedKeys: string[];
} {
  const entries = Object.entries(records);
  if (entries.length <= 1) {
    return { deduped: { ...records }, removedKeys: [] };
  }

  const sorted = [...entries].sort(
    ([, a], [, b]) => (b?.save_time || 0) - (a?.save_time || 0),
  );

  const kept: Array<[string, T]> = [];
  const removedKeys: string[] = [];

  for (const [key, record] of sorted) {
    if (!record) {
      removedKeys.push(key);
      continue;
    }

    if (isPrivatePlayRecordKey(key)) {
      kept.push([key, record]);
      continue;
    }

    const existingMatch = kept.find(
      ([keptKey, keptRecord]) =>
        !isPrivatePlayRecordKey(keptKey) &&
        isSamePlayRecordMedia(keptRecord, record),
    );

    if (existingMatch) {
      // 如果最新记录缺失有效年份而旧记录有年份，补齐年份避免信息丢失
      if (
        !normalizePlayRecordYear(existingMatch[1].year) &&
        normalizePlayRecordYear(record.year)
      ) {
        existingMatch[1] = {
          ...existingMatch[1],
          year: record.year,
        };
      }
      removedKeys.push(key);
    } else {
      kept.push([key, record]);
    }
  }

  return {
    deduped: Object.fromEntries(kept),
    removedKeys,
  };
}

export function findLatestMatchingPlayRecord<T extends PlayRecordDedupeShape>(
  records: Record<string, T>,
  target: { title: string; year?: string },
): (T & { key: string; source: string; id: string }) | null {
  if (!normalizePlayRecordTitle(target.title)) {
    return null;
  }

  const probe = {
    title: target.title,
    year: target.year || '',
  };

  let best: (T & { key: string; source: string; id: string }) | null = null;
  for (const [key, record] of Object.entries(records)) {
    if (!record || isPrivatePlayRecordKey(key)) continue;
    const plusIndex = key.indexOf('+');
    if (plusIndex <= 0 || plusIndex >= key.length - 1) continue;
    if (!isSamePlayRecordMedia(record, probe)) continue;

    if (!best || (record.save_time || 0) > (best.save_time || 0)) {
      best = {
        ...record,
        key,
        source: key.slice(0, plusIndex),
        id: key.slice(plusIndex + 1),
      };
    }
  }

  return best;
}
