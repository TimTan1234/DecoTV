import { SearchResultLoadMode } from '@/lib/admin.types';

export interface AlertModalProps {
  isOpen: boolean;
  onClose: () => void;
  type: 'success' | 'error' | 'warning';
  title: string;
  message?: string;
  timer?: number;
  showConfirm?: boolean;
  onConfirm?: () => void;
  confirmText?: string;
  cancelText?: string;
}

export interface LoadingState {
  [key: string]: boolean;
}

// 新增站点配置类型
export interface SiteConfig {
  SiteName: string;
  Announcement: string;
  SearchDownstreamMaxPage: number;
  SiteInterfaceCacheTime: number;
  DoubanProxyType: string;
  DoubanProxy: string;
  DoubanImageProxyType: string;
  DoubanImageProxy: string;
  TmdbApiKey: string;
  TmdbProxyType: 'direct' | 'forward' | 'reverse';
  TmdbProxy: string;
  TmdbReverseProxy: string;
  DisableYellowFilter: boolean;
  PreferredMinHeight?: 720 | 1080;
  FluidSearch: boolean;
  SearchResultLoadMode: SearchResultLoadMode;
  // 登录页面背景图
  LoginBackground: string;
}

// 视频源数据类型
export interface DataSource {
  name: string;
  key: string;
  api: string;
  detail?: string;
  disabled?: boolean;
  disabledByHeartbeat?: boolean;
  lastHeartbeatAt?: string;
  lastHeartbeatStatus?: 'valid' | 'invalid';
  lastHeartbeatMessage?: string;
  lastHeartbeatSpeedMbps?: number;
  lastHeartbeatHeight?: number;
  qualitySamples?: number[];
  lastPeakSpeedMbps?: number;
  lastPeakAt?: string;
  heartbeatFailCount?: number;
  is_adult?: boolean; // 标记是否为成人资源
  disable_ad_filter?: boolean; // 该源不走 m3u8 广告过滤代理
  pinned?: boolean; // 锁定：源池换优时永不被换下
  addedByPool?: boolean; // 由候选源池补进或换入
  from: 'config' | 'custom';
}

// 自定义分类数据类型
export interface CustomCategory {
  name?: string;
  type: 'movie' | 'tv';
  query: string;
  disabled?: boolean;
  from: 'config' | 'custom';
}
