import type { ApiSite } from '../config';
import { lineEpisodeKey } from '../player/episode-match';

export type DetailLine = {
  lineId: string;
  rows: { id: string; title: string; generatedTitle?: boolean }[];
};

export type EpisodeIds = {
  videoId: string;
  lineId: string;
  episodeId: string;
};

type Catalogue = {
  lines: DetailLine[];
  until: number;
  weight: number;
};

// Search, detail and resolve may be bundled into different Next route modules.
// Share only the trusted detail rows. No media URL or per-user preference here.
const shared = globalThis as typeof globalThis & {
  decotvLineCatalogues?: Map<string, Catalogue>;
};
const catalogues = (shared.decotvLineCatalogues ??= new Map());
const CATALOGUE_TTL_MS = 30 * 60_000;
const MAX_CATALOGUES = 128;
// Bound variable-length IDs as well as the number of video records.
const MAX_WEIGHT = 6 * 1024 * 1024;

function catalogueKey(site: ApiSite, videoId: string) {
  return JSON.stringify([
    site.key,
    site.bridgeRevision,
    site.bridgeIdentity,
    videoId,
  ]);
}

export function rememberLines(
  site: ApiSite,
  videoId: string,
  lines: DetailLine[],
) {
  if (site.bridgeProvider === 'legado') return false;
  const key = catalogueKey(site, videoId);
  catalogues.delete(key);
  if (lines.length < 2) return false;
  const now = Date.now();
  let weight = 0;
  for (const line of lines) {
    weight += line.lineId.length;
    for (const row of line.rows)
      weight += 64 + row.id.length + row.title.length;
  }
  if (weight > MAX_WEIGHT) return false;
  let total = weight;
  for (const [id, entry] of catalogues) {
    if (entry.until <= now) catalogues.delete(id);
    else total += entry.weight;
  }
  for (const [id, entry] of catalogues) {
    if (catalogues.size < MAX_CATALOGUES && total <= MAX_WEIGHT) break;
    catalogues.delete(id);
    total -= entry.weight;
  }
  catalogues.set(key, { lines, weight, until: now + CATALOGUE_TTL_MS });
  return true;
}

export function forgetLines(keep?: Set<string>) {
  for (const key of catalogues.keys()) {
    if (!keep?.has(JSON.parse(key)[0])) catalogues.delete(key);
  }
}

export function cachedLines(site: ApiSite, videoId: string) {
  if (site.bridgeProvider === 'legado') return;
  const key = catalogueKey(site, videoId);
  const entry = catalogues.get(key);
  if (!entry) return;
  if (entry.until <= Date.now()) {
    catalogues.delete(key);
    return;
  }
  catalogues.delete(key);
  catalogues.set(key, entry);
  return entry.lines;
}

/**
 * Derive alternatives strictly from the original signed row in this video.
 * A client-supplied line ID, ambiguous numbering, or another season cannot
 * introduce a new target. Never duplicate an identical play request.
 */
export function episodeChoices(ids: EpisodeIds, lines?: DetailLine[]) {
  const choices = [ids];
  if (!lines?.length) return choices;
  const matches = lines.filter((line) => line.lineId === ids.lineId);
  if (matches.length !== 1) return choices;
  const original = matches[0].rows;
  const references = original.filter((row) => row.id === ids.episodeId);
  if (references.length !== 1) return choices;
  const single = original.length === 1;
  if (references[0].generatedTitle && !single) return choices;
  const key = lineEpisodeKey(references[0].title, single);
  if (
    !key ||
    original.filter((row) => lineEpisodeKey(row.title, single) === key)
      .length !== 1
  )
    return choices;
  for (const line of lines) {
    if (
      line.lineId === ids.lineId ||
      lines.some((other) => other !== line && other.lineId === line.lineId)
    )
      continue;
    const rows = line.rows.filter((row) => {
      if (row.generatedTitle || references[0].generatedTitle) {
        const singleMovie = (k: string) => k === 'movie' || k === 'episode::1';
        return (
          single &&
          line.rows.length === 1 &&
          singleMovie(key) &&
          singleMovie(lineEpisodeKey(row.title, true))
        );
      }
      return (
        lineEpisodeKey(row.title, single && line.rows.length === 1) === key
      );
    });
    if (
      rows.length !== 1 ||
      line.rows.some((other) => other !== rows[0] && other.id === rows[0].id)
    )
      continue;
    choices.push({
      videoId: ids.videoId,
      lineId: line.lineId,
      episodeId: rows[0].id,
    });
  }
  return choices;
}
