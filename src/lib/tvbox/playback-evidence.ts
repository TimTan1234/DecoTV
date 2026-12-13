import type { SourceConfigEntry } from '../admin.types';
import { recentEvidence } from '../source-pool-policy';

export const TRIAL_OBSERVATION_MS = 5000;
export const TRIAL_TIMEOUT_MS = 30000;

export type TrialSample = {
  time: number;
  frames: number | null;
};

type Observation = TrialSample & { at: number };

export function validTrialSample(value: unknown): value is TrialSample {
  if (!value || typeof value !== 'object') return false;
  const { time, frames } = value as TrialSample;
  return (
    Number.isFinite(time) &&
    time >= 0 &&
    time < 86400 &&
    (frames === null || (Number.isSafeInteger(frames) && frames >= 0))
  );
}

export function observeTrial(
  samples: Observation[],
  sample: TrialSample,
  now: number,
) {
  const last = samples.at(-1);
  if (last) {
    const elapsed = (now - last.at) / 1000;
    const advance = sample.time - last.time;
    if (
      elapsed < 1 ||
      elapsed > 4.5 ||
      advance < elapsed * 0.5 ||
      advance > elapsed * 1.4 ||
      (sample.frames === null) !== (last.frames === null) ||
      (sample.frames !== null &&
        last.frames !== null &&
        sample.frames <= last.frames)
    )
      return false;
  }
  samples.push({ ...sample, at: now });
  return true;
}

export function tvboxAdmissionCurrent(source: SourceConfigEntry, now: number) {
  const evidence = source.tvboxPlaybackEvidence;
  return Boolean(
    evidence &&
    evidence.candidateKey === source.key &&
    evidence.result === 'passed' &&
    Date.parse(evidence.verifiedAt) <= now &&
    evidence.endpointId === source.endpointId &&
    evidence.endpointRevision === source.endpointRevision &&
    (now <= Date.parse(evidence.expiresAt) ||
      (source.playbackStatus === 'passed' &&
        recentEvidence(source.lastPlaybackAt, now))),
  );
}
