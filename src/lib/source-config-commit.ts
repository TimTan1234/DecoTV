import type { AdminConfig } from './admin.types';

/** Serial compare-and-save for a single application process. No network work runs under this lock. */
export function createConfigCommit(
  read: () => Promise<AdminConfig | null>,
  save: (config: AdminConfig) => Promise<AdminConfig>,
  invalidate: () => void,
) {
  let queue: Promise<unknown> = Promise.resolve();
  return (config: AdminConfig): Promise<AdminConfig> => {
    const commit = queue.then(async () => {
      const current = await read();
      if (
        current &&
        (current.configRevision || 0) !== (config.configRevision || 0)
      ) {
        invalidate();
        throw new Error('配置版本冲突，请刷新后重试');
      }
      const next = {
        ...config,
        configRevision: (current?.configRevision || 0) + 1,
      };
      // Changing a request address invalidates all in-flight endpoint results.
      for (const field of ['SourceConfig', 'SourcePool'] as const) {
        const entries = config[field]?.map((source) => {
          const previous = current?.[field]?.find((s) => s.key === source.key);
          const existingEndpoint = current?.[field]?.some(
            (s) =>
              s.endpointId &&
              s.endpointId === source.endpointId &&
              s.api === source.api,
          );
          const candidateDisabled =
            field === 'SourcePool' &&
            previous?.disabled !== source.disabled &&
            (source.tvboxManaged || source.tvboxBinding);
          return previous &&
            ((previous.api !== source.api && !existingEndpoint) ||
              candidateDisabled)
            ? {
                ...source,
                endpointRevision: (previous.endpointRevision || 1) + 1,
                playbackStatus: 'unverified' as const,
                lastPlaybackAt: undefined,
                tvboxPlaybackVerifiedAt: undefined,
                tvboxPlaybackEvidence: undefined,
                lastHeartbeatAt: undefined,
                heartbeatFailCount: 0,
                lastHeartbeatMessage: undefined,
                lastHeartbeatLatencyMs: undefined,
                playbackHistory: [],
                verificationStartedAt: undefined,
                lastHeartbeatStatus: undefined,
                lastHeartbeatSpeedMbps: undefined,
                lastPeakAt: undefined,
                lastPeakSpeedMbps: undefined,
                qualitySamples: [],
                lastHeartbeatHeight: undefined,
              }
            : source;
        });
        if (field === 'SourceConfig') next.SourceConfig = entries || [];
        else next.SourcePool = entries as AdminConfig['SourcePool'];
      }
      return save(next);
    });
    queue = commit.catch(() => undefined);
    return commit;
  };
}
