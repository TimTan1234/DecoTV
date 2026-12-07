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

export interface SourceHeartbeatConfig {
  enabled: boolean;
  intervalMinutes: number;
  minValidSources: number;
  timeoutMs: number;
  lastRunAt?: string;
  lastSummary?: SourceHeartbeatSummary;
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
  SourceConfig: {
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
    is_adult?: boolean;
    disable_ad_filter?: boolean;
  }[];
  SourceHeartbeatConfig?: SourceHeartbeatConfig;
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
