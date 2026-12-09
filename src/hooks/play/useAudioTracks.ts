'use client';

import type Hls from 'hls.js';
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

import { isLikelyHlsUrl } from '@/lib/player/hls-url';
import { type SearchResult } from '@/lib/types';

import type { DecoPlayerHandle } from '@/components/player/types';

import { isPrivateLibrarySource } from './usePlayPersistence';

const PREFERRED_AUDIO_LANG_KEY = 'preferred_audio_lang';

export interface AudioTrack {
  id: number;
  name: string;
  lang?: string;
  isDefault: boolean;
  hlsIndex?: number;
}

export interface HlsAudioTrackEntry {
  id?: number;
  name?: string;
  lang?: string;
  default?: boolean;
}

export interface HlsAudioTrackSwitchPayload {
  id?: number;
}

function normalizeAudioLang(rawLang?: string): string {
  if (!rawLang) {
    return '';
  }

  return rawLang.trim().toLowerCase();
}

function mapAudioLanguageLabel(rawLang?: string): string {
  const lang = normalizeAudioLang(rawLang);
  if (!lang) {
    return '';
  }

  if (lang === 'zh-cn' || lang === 'cmn' || lang === 'zh-hans') {
    return '普通话';
  }

  if (
    lang === 'zh-tw' ||
    lang === 'zh-hk' ||
    lang === 'yue' ||
    lang === 'zh-hant'
  ) {
    return '粤语/繁中';
  }

  if (lang === 'zh' || lang === 'chi' || lang === 'zho') {
    return '中文';
  }

  if (lang === 'en' || lang === 'eng') {
    return 'English';
  }

  if (lang === 'ja' || lang === 'jpn') {
    return '日语';
  }

  if (lang === 'ko' || lang === 'kor') {
    return '韩语';
  }

  return rawLang || lang;
}

function isUsefulTrackName(rawName?: string): boolean {
  if (!rawName) {
    return false;
  }

  const normalized = rawName.trim();
  if (!normalized) {
    return false;
  }

  if (/^\d+$/.test(normalized)) {
    return false;
  }

  if (/^audio\s*\d+$/i.test(normalized)) {
    return false;
  }

  return true;
}

function resolveAudioTrackName(
  rawName: string | undefined,
  rawLang: string | undefined,
  index: number,
): string {
  if (isUsefulTrackName(rawName)) {
    return (rawName || '').trim();
  }

  const mappedLanguage = mapAudioLanguageLabel(rawLang);
  if (mappedLanguage) {
    return mappedLanguage;
  }

  return `音轨 ${index + 1}`;
}

function loadPreferredAudioLang(): string {
  if (typeof window === 'undefined') {
    return '';
  }

  try {
    return normalizeAudioLang(
      localStorage.getItem(PREFERRED_AUDIO_LANG_KEY) || '',
    );
  } catch {
    return '';
  }
}

function savePreferredAudioLang(rawLang?: string) {
  if (typeof window === 'undefined') {
    return;
  }

  const normalized = normalizeAudioLang(rawLang);
  if (!normalized) {
    return;
  }

  try {
    localStorage.setItem(PREFERRED_AUDIO_LANG_KEY, normalized);
  } catch {
    // ignore storage failures
  }
}

function appendAudioStreamIndex(url: string, audioStreamIndex: number): string {
  if (!url) {
    return url;
  }

  try {
    const base =
      typeof window !== 'undefined'
        ? window.location.origin
        : 'http://localhost';
    const parsed = new URL(url, base);
    parsed.searchParams.set('audioStreamIndex', String(audioStreamIndex));

    if (/^https?:\/\//i.test(url)) {
      return parsed.toString();
    }

    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    const separator = url.includes('?') ? '&' : '?';
    return `${url}${separator}audioStreamIndex=${encodeURIComponent(String(audioStreamIndex))}`;
  }
}

function parseAudioStreamIndexFromUrl(url: string): number {
  if (!url) {
    return -1;
  }

  try {
    const base =
      typeof window !== 'undefined'
        ? window.location.origin
        : 'http://localhost';
    const parsed = new URL(url, base);
    const rawValue = parsed.searchParams.get('audioStreamIndex');
    if (!rawValue || !/^\d+$/.test(rawValue)) {
      return -1;
    }
    return Number(rawValue);
  } catch {
    return -1;
  }
}

interface UseAudioTracksOptions {
  currentSource: string;
  currentId: string;
  currentEpisodeIndex: number;
  detail: SearchResult | null;
  videoUrl: string;
  setVideoUrl: (url: string) => void;
  playerRef: MutableRefObject<DecoPlayerHandle | null>;
  resumeTimeRef: MutableRefObject<number | null>;
  privateProgressPausedRef: MutableRefObject<boolean>;
}

export function useAudioTracks({
  currentSource,
  currentId,
  currentEpisodeIndex,
  detail,
  videoUrl,
  setVideoUrl,
  playerRef,
  resumeTimeRef,
  privateProgressPausedRef,
}: UseAudioTracksOptions) {
  const [audioTracks, setAudioTracks] = useState<AudioTrack[]>([]);
  const [currentAudioTrack, setCurrentAudioTrack] = useState(-1);
  const [isAudioTrackSwitching, setIsAudioTrackSwitching] = useState(false);

  const audioTracksRef = useRef<AudioTrack[]>([]);
  const currentAudioTrackRef = useRef(-1);
  const pendingPrivateAudioSwitchRef = useRef(false);
  const preferredAudioScopeRef = useRef('');

  useEffect(() => {
    audioTracksRef.current = audioTracks;
    currentAudioTrackRef.current = currentAudioTrack;
  }, [audioTracks, currentAudioTrack]);

  const isPrivateEmbyLikeSource =
    isPrivateLibrarySource(currentSource) &&
    (detail?.connector_type === 'emby' ||
      detail?.connector_type === 'jellyfin');

  const resetAudioTrackState = useCallback(() => {
    setAudioTracks([]);
    setCurrentAudioTrack(-1);
    setIsAudioTrackSwitching(false);
  }, []);

  const resetPendingPrivateAudioSwitch = () => {
    if (!pendingPrivateAudioSwitchRef.current) return;
    pendingPrivateAudioSwitchRef.current = false;
    privateProgressPausedRef.current = false;
    setIsAudioTrackSwitching(false);
  };

  const resolveActiveHlsTrackIndex = useCallback(
    (
      hls: Hls,
      tracks: AudioTrack[],
      payload?: HlsAudioTrackSwitchPayload,
    ): number => {
      if (typeof hls.audioTrack === 'number' && hls.audioTrack >= 0) {
        return hls.audioTrack;
      }

      const switchedId =
        typeof payload?.id === 'number' && payload.id >= 0 ? payload.id : -1;
      if (switchedId >= 0) {
        const matchedTrack = tracks.find(
          (track) => track.id === switchedId || track.hlsIndex === switchedId,
        );
        if (typeof matchedTrack?.hlsIndex === 'number') {
          return matchedTrack.hlsIndex;
        }

        return switchedId;
      }

      return -1;
    },
    [],
  );

  useEffect(() => {
    resetAudioTrackState();
    privateProgressPausedRef.current = false;
    pendingPrivateAudioSwitchRef.current = false;
    preferredAudioScopeRef.current = '';
  }, [
    currentSource,
    currentId,
    currentEpisodeIndex,
    privateProgressPausedRef,
    resetAudioTrackState,
  ]);

  useEffect(() => {
    if (!isPrivateEmbyLikeSource || !detail) {
      return;
    }

    const rawTracks = detail.private_audio_streams || [];
    if (rawTracks.length < 2) {
      resetAudioTrackState();
      return;
    }

    const mappedTracks = rawTracks
      .map((stream, index) => {
        const parsedIndex = Number(stream.index);
        if (!Number.isFinite(parsedIndex) || parsedIndex < 0) {
          return null;
        }

        return {
          id: Math.floor(parsedIndex),
          name: resolveAudioTrackName(
            stream.display_title,
            stream.language,
            index,
          ),
          lang: stream.language,
          isDefault: Boolean(stream.is_default),
        } as AudioTrack;
      })
      .filter((track): track is AudioTrack => Boolean(track))
      .sort((left, right) => left.id - right.id);

    if (mappedTracks.length < 2) {
      resetAudioTrackState();
      return;
    }

    setAudioTracks(mappedTracks);

    const activeUrl =
      videoUrl ||
      detail.episodes?.[currentEpisodeIndex] ||
      detail.episodes?.[0] ||
      '';
    let selectedTrackIndex = parseAudioStreamIndexFromUrl(activeUrl);
    if (selectedTrackIndex < 0) {
      selectedTrackIndex =
        mappedTracks.find((track) => track.isDefault)?.id ?? mappedTracks[0].id;
    }
    setCurrentAudioTrack(selectedTrackIndex);

    const preferredAudioLang = loadPreferredAudioLang();
    if (!preferredAudioLang) {
      return;
    }

    const scopeKey = `${detail.connector_id || ''}:${detail.source_item_id || ''}`;
    if (preferredAudioScopeRef.current === scopeKey) {
      return;
    }

    preferredAudioScopeRef.current = scopeKey;
    const preferredTrack = mappedTracks.find(
      (track) => normalizeAudioLang(track.lang) === preferredAudioLang,
    );

    if (!preferredTrack || preferredTrack.id === selectedTrackIndex) {
      return;
    }

    const targetUrl = appendAudioStreamIndex(activeUrl, preferredTrack.id);
    setCurrentAudioTrack(preferredTrack.id);
    if (targetUrl && targetUrl !== activeUrl) {
      setVideoUrl(targetUrl);
    }
  }, [
    currentEpisodeIndex,
    detail,
    isPrivateEmbyLikeSource,
    resetAudioTrackState,
    setVideoUrl,
    videoUrl,
  ]);

  useEffect(() => {
    if (!videoUrl) {
      return;
    }

    if (isPrivateEmbyLikeSource || isLikelyHlsUrl(videoUrl)) {
      return;
    }

    resetAudioTrackState();
  }, [isPrivateEmbyLikeSource, resetAudioTrackState, videoUrl]);

  const handleAudioTrackSelect = async (track: AudioTrack) => {
    if (typeof track.hlsIndex === 'number') {
      const hls = playerRef.current?.hls;
      if (!hls) {
        return;
      }

      if (hls.audioTrack === track.hlsIndex) {
        return;
      }

      try {
        hls.audioTrack = track.hlsIndex;
        setCurrentAudioTrack(track.hlsIndex);
        savePreferredAudioLang(track.lang);
      } catch (error) {
        // eslint-disable-next-line no-console
        console.warn('切换 HLS 音轨失败:', error);
      }
      return;
    }

    if (!isPrivateEmbyLikeSource) {
      return;
    }

    if (track.id === currentAudioTrackRef.current) {
      return;
    }

    const currentTime = playerRef.current?.currentTime || 0;
    resumeTimeRef.current = currentTime;
    setCurrentAudioTrack(track.id);
    savePreferredAudioLang(track.lang);

    const nextUrl = appendAudioStreamIndex(videoUrl, track.id);
    if (!nextUrl || nextUrl === videoUrl) {
      return;
    }

    pendingPrivateAudioSwitchRef.current = true;
    privateProgressPausedRef.current = true;
    setIsAudioTrackSwitching(true);
    setVideoUrl(nextUrl);
  };

  const playerAudioTracks = audioTracks.map((track) => ({
    key: `${track.id}:${track.hlsIndex ?? ''}`,
    label: track.name,
    selected:
      typeof track.hlsIndex === 'number'
        ? track.hlsIndex === currentAudioTrack
        : track.id === currentAudioTrack,
  }));

  const handlePlayerAudioTrackSelect = (key: string) => {
    const selectedTrack = audioTracksRef.current.find(
      (track) => `${track.id}:${track.hlsIndex ?? ''}` === key,
    );
    if (selectedTrack) {
      void handleAudioTrackSelect(selectedTrack);
    }
  };

  const handleHlsAudioTracksUpdated = (
    hls: Hls,
    data: { audioTracks?: HlsAudioTrackEntry[] },
  ) => {
    const nextTracks = (
      Array.isArray(data?.audioTracks)
        ? data.audioTracks
        : Array.isArray(hls.audioTracks)
          ? hls.audioTracks
          : []
    ) as HlsAudioTrackEntry[];

    if (nextTracks.length < 2) {
      resetAudioTrackState();
      return;
    }

    const mappedTracks: AudioTrack[] = nextTracks.map((track, index) => ({
      id:
        typeof track.id === 'number' && Number.isFinite(track.id)
          ? track.id
          : index,
      name: resolveAudioTrackName(track.name, track.lang, index),
      lang: track.lang,
      isDefault: Boolean(track.default),
      hlsIndex: index,
    }));

    setAudioTracks(mappedTracks);
    const activeHlsIndex = resolveActiveHlsTrackIndex(hls, mappedTracks);
    const fallbackHlsIndex =
      mappedTracks.find((track) => track.isDefault)?.hlsIndex ??
      mappedTracks[0].hlsIndex ??
      -1;
    setCurrentAudioTrack(
      activeHlsIndex >= 0 ? activeHlsIndex : fallbackHlsIndex,
    );

    const preferredAudioLang = loadPreferredAudioLang();
    if (!preferredAudioLang) {
      return;
    }

    const preferredTrack = mappedTracks.find(
      (track) => normalizeAudioLang(track.lang) === preferredAudioLang,
    );

    if (
      preferredTrack &&
      typeof preferredTrack.hlsIndex === 'number' &&
      preferredTrack.hlsIndex !==
        (activeHlsIndex >= 0 ? activeHlsIndex : fallbackHlsIndex)
    ) {
      hls.audioTrack = preferredTrack.hlsIndex;
    }
  };

  const handleHlsAudioTrackSwitched = (
    hls: Hls,
    data: HlsAudioTrackSwitchPayload,
  ) => {
    const switchedIndex = resolveActiveHlsTrackIndex(
      hls,
      audioTracksRef.current,
      data,
    );

    setCurrentAudioTrack(switchedIndex);
    const switchedTrack = audioTracksRef.current.find(
      (track) => track.hlsIndex === switchedIndex,
    );
    savePreferredAudioLang(switchedTrack?.lang);
  };

  return {
    audioTracks,
    isAudioTrackSwitching,
    playerAudioTracks,
    resetPendingPrivateAudioSwitch,
    handlePlayerAudioTrackSelect,
    handleHlsAudioTracksUpdated,
    handleHlsAudioTrackSwitched,
  };
}
