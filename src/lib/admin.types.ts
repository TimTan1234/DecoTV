export interface SourceHeartbeatSummary {
  total: number;
  checked: number;
  skipped: number;
  valid: number;
  invalid: number;
  activeValidCount: number;
  disabledKeys: string[];
  enabledKeys: string[];
  lowSourceWarning: boolean;
}

/** 高峰测速：在高峰时段额外测一轮，让排序和换优按晚高峰的实际速度判断 */
export interface PeakHoursConfig {
  enabled: boolean;
  timezone: string; // IANA 时区，如 Asia/Kuala_Lumpur
  startHour: number; // 0-23，含
  endHour: number; // 0-23，不含；小于 startHour 表示跨午夜
  lastRunAt?: string; // 上一次高峰测速时间
}

export interface SourceHeartbeatConfig {
  enabled: boolean;
  intervalMinutes: number;
  minValidSources: number;
  timeoutMs: number;
  peakHours?: PeakHoursConfig;
  lastRunAt?: string;
  lastSummary?: SourceHeartbeatSummary;
}

export interface SourceConfigEntry {
  tvboxManaged?: boolean;
  tvboxBinding?: boolean;
  subscriptionManaged?: boolean;
  subscriptionSuspended?: boolean;
  tvboxPlaybackEvidence?: {
    candidateKey: string;
    result: 'passed';
    endpointId: string;
    endpointRevision: number;
    transactionId: string;
    actor: string;
    videoId: string;
    episode: number;
    verifiedAt: string;
    expiresAt: string;
    observedMs: number;
    advancedSeconds: number;
    decodedFrames?: number;
  };
  tvboxPlaybackVerifiedAt?: string;
  legacyUnresolved?: boolean;
  endpointId?: string;
  endpointRevision?: number;
  sources?: {
    subscriptionId: string;
    revision: number;
    upstreamKey: string;
    name: string;
    api: string;
    missing?: number;
  }[];
  aliases?: string[];
  conflictGroups?: string[];
  conflictOverride?: boolean;
  demoted?: boolean;
  verificationStartedAt?: string;
  playbackStatus?: 'passed' | 'failed' | 'unverified';
  lastPlaybackAt?: string;
  playbackHistory?: {
    at: string;
    passed: boolean;
    speedMbps?: number;
    height?: number;
    peak?: boolean;
  }[];
  swapCooldownUntil?: string;

  key: string;
  name: string;
  api: string;
  detail?: string;
  from: 'config' | 'custom';
  disabled?: boolean;
  disabledByHeartbeat?: boolean;
  heartbeatFailCount?: number;
  lastHeartbeatAt?: string;
  lastHeartbeatStatus?: 'valid' | 'invalid';
  lastHeartbeatMessage?: string;
  lastHeartbeatLatencyMs?: number;
  lastHeartbeatSpeedMbps?: number;
  lastHeartbeatHeight?: number;
  qualitySamples?: number[];
  lastPeakSpeedMbps?: number; // 最近一次高峰测速的速度
  lastPeakAt?: string;
  is_adult?: boolean;
  disable_ad_filter?: boolean;
  pinned?: boolean; // 锁定：源池换优时永不被换下
  addedByPool?: boolean; // 由候选源池补进或换入
}

export type SubscriptionFormat = 'decotv' | 'tvbox';

export interface SourcePoolSubscription {
  format?: SubscriptionFormat;
  contentDigest?: string;
  subscriptionId?: string;
  revision?: number;
  priority?: number;
  lastListing?: { key: string; name: string; api: string; detail?: string }[];
  lastCompleteListing?: SourcePoolSubscription['lastListing'];
  pendingSnapshot?: {
    id: string;
    at: string;
    sites: { key: string; name: string; api: string; detail?: string }[];
  };
  stats?: {
    total: number;
    filtered?: number;
    shared: number;
    conflicts: number;
    waiting: number;
    added: number;
  };
  name: string;
  url: string;
  enabled: boolean;
  lastValidCount?: number;
  lastSuccessAt?: string;
  lastPartialAt?: string;
  lastAttemptAt?: string;
  failureCount?: number;
  nextRetryAt?: string;
  lastError?: string;
}

export interface SourcePoolSwap {
  out: { key: string; name: string; speedMbps?: number };
  in: { key: string; name: string; speedMbps?: number };
}

export interface SourcePoolSummary {
  attempted?: number;
  skipped?: number;
  discarded?: number;
  elapsedMs?: number;
  suggestedPromoted?: { key: string; name: string; speedMbps?: number }[];
  suggestedSwapped?: SourcePoolSwap[];
  synced: boolean;
  syncAdded: number;
  syncRemoved: number;
  syncBindingsAdded?: number;
  syncBindingsRemoved?: number;
  waitingActivated?: number;
  activeWaiting?: number;
  pausedRestored?: number;
  coolingRestored?: number;
  syncErrors: string[];
  probed: number;
  probedValid: number;
  prunedKeys: string[]; // 连续失败达到上限被移出候选池的源
  poolSize: number;
  activeValidCount: number;
  promoted: { key: string; name: string; speedMbps?: number }[];
  swapped: SourcePoolSwap[];
}

export interface SourcePoolConfig {
  enabled: boolean;
  subscriptions: SourcePoolSubscription[];
  targetActive: number;
  syncIntervalHours: number;
  lastSyncAt?: string;
  lastRunAt?: string;
  lastSummary?: SourcePoolSummary;
  observationOnly?: boolean;
  waiting?: PoolCandidate[];
  decisionHistory?: {
    at: string;
    observation: boolean;
    summary: SourcePoolSummary;
    decisions: SourcePoolDecision[];
  }[];
  evictions?: Record<
    string,
    {
      count: number;
      retryAt: string;
      ignored?: boolean;
      candidate?: PoolCandidate;
      reason?: string;
      at?: string;
    }
  >;
}

/** 候选源：基本字段 + 心跳字段，另记来源订阅名（'demoted' 表示从正式源换下来的） */
export interface PoolCandidate extends SourceConfigEntry {
  origin: string;
  queuedAt?: string;
  admittedAt?: string;
  lastAdmittedAt?: string;
  capacityState?: 'waiting' | 'paused';
  consecutiveValid?: number;
  missingSyncCount?: number;
  lastProbeAttemptAt?: string;
  nextProbeAt?: string;
}

/**
 * Optional TVBox Bridge approvals. The Bridge address and credentials come
 * from deployment environment variables, never from this stored config.
 */
export interface TvboxBridgeConfig {
  enabled: boolean;
  /** Allow approved Bridge sources to join playback recovery searches. */
  autoRecovery?: boolean;
  configId: string;
  revision: number;
  /**
   * Digest of the Bridge plugin, configuration and site registry that was
   * reviewed. Approvals without it (saved before identities existed) are
   * never used and must be re-approved.
   */
  identity?: string;
  updatedAt: string;
  sources: { id: string; key: string; name: string; is_adult?: boolean }[];
  /**
   * Plugin sites an owner confirmed from one TVBox subscription. DecoTV
   * generated the Bridge configuration from them; approvals are bound
   * automatically only when the Bridge reports exactly this request
   * (fingerprint) on the same reviewed plugin.
   */
  managed?: TvboxBridgeManaged;
  pending?: TvboxBridgeManaged;
  revokedBySubscription?: Record<string, string[]>;
  lastFailure?: { code: string; rolledBack?: boolean; hadPrevious: boolean };
}

export interface TvboxBridgeManaged {
  subscriptionId: string;
  subscriptionName: string;
  /** SHA-256 of the reviewed plugin the owner confirmed. */
  pluginSha256: string;
  /** Digest of the submitted site list; the Bridge echoes it once applied. */
  fingerprint: string;
  state: 'applying' | 'active' | 'failed';
  subscriptionRevision?: number;
  baseRevision?: number;
  expectedRevision?: number;
  expectedIdentity?: string;
  error?: string;
  requestedAt: string;
  appliedAt?: string;
  sites: {
    /** Subscription site id (tvb_...). */
    siteId: string;
    upstreamHash?: string;
    /** Bridge runtime key; the plugin class name. */
    sourceId: string;
    name: string;
  }[];
  /** Subscription site ids the owner stopped; never re-enabled implicitly. */
  revoked?: string[];
}

export type SearchResultLoadMode = 'infinite' | 'pagination';

export interface AdminConfig {
  configRevision?: number;
  ConfigSubscribtion: {
    URL: string;
    AutoUpdate: boolean;
    LastCheck: string;
  };
  ConfigFile: string;
  SiteConfig: {
    SiteName: string;
    Announcement: string;
    SearchDownstreamMaxPage: number;
    SiteInterfaceCacheTime: number;
    DoubanProxyType: string;
    DoubanProxy: string;
    DoubanImageProxyType: string;
    DoubanImageProxy: string;
    TmdbProxyType?: 'direct' | 'forward' | 'reverse';
    TmdbProxy?: string;
    TmdbReverseProxy?: string;
    DisableYellowFilter: boolean;
    PreferredMinHeight?: 720 | 1080;
    FluidSearch: boolean;
    SearchResultLoadMode: SearchResultLoadMode;
    LoginBackground?: string;
  };
  UserConfig: {
    RegistrationEnabled: boolean;
    RegistrationDefaultUserGroup: string;
    Users: {
      username: string;
      role: 'user' | 'admin' | 'owner';
      banned?: boolean;
      enabledApis?: string[];
      tags?: string[];
    }[];
    Tags?: {
      name: string;
      enabledApis: string[];
    }[];
  };
  SourceConfig: SourceConfigEntry[];
  SourceHeartbeatConfig?: SourceHeartbeatConfig;
  SourcePoolConfig?: SourcePoolConfig;
  SourcePool?: PoolCandidate[];
  TvboxBridgeConfig?: TvboxBridgeConfig;
  LegadoSources?: {
    id: string;
    identity: string;
    name: string;
    is_adult: boolean;
  }[];
  CustomCategories: {
    name?: string;
    type: 'movie' | 'tv';
    query: string;
    from: 'config' | 'custom';
    disabled?: boolean;
  }[];
  TMDBConfig?: {
    ApiKey: string;
    ProxyType: 'direct' | 'forward' | 'reverse';
    Proxy: string;
    ReverseProxy: string;
  };
  AdFilterConfig?: {
    enabled: boolean;
  };
}

export interface AdminConfigResult {
  Role: 'owner' | 'admin';
  Config: AdminConfig;
}

export interface SourcePoolDecision {
  counterpart?: Omit<SourcePoolDecision, 'counterpart'>;
  key: string;
  reason: string;
  samples: number;
  successRate: number;
  speedMbps?: number;
  speedDeviation?: number;
  height?: number;
  evidenceAgeMs?: number;
  cooldownUntil?: string;
}
