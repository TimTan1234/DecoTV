import { toSimplifiedSync } from '../chinese';

export function normalizePlayTitle(value: string) {
  return toSimplifiedSync(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}
