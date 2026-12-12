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

export interface SourcePoolSubscription {
  name: string;
  url: string;
  enabled: boolean;
}

export interface SourcePoolSwap {
  out: { key: string; name: string; speedMbps?: number };
  in: { key: string; name: string; speedMbps?: number };
}

export interface SourcePoolSummary {
  synced: boolean;
  syncAdded: number;
  syncRemoved: number;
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
}

/** 候选源：基本字段 + 心跳字段，另记来源订阅名（'demoted' 表示从正式源换下来的） */
export interface PoolCandidate extends SourceConfigEntry {
  origin: string;
  consecutiveValid?: number;
}

export type SearchResultLoadMode = 'infinite' | 'pagination';

export interface AdminConfig {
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
