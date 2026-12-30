/* eslint-disable @typescript-eslint/no-explicit-any, no-console, @typescript-eslint/no-non-null-assertion */
import { db } from '@/lib/db';

import { AdminConfig, SearchResultLoadMode } from './admin.types';
import { playbackRuntime } from './playback-runtime';
import { createConfigCommit } from './source-config-commit';
import {
  cloneDefaultPresetVideoSources,
  getDefaultSourceHeartbeatConfig,
  normalizeSourceHeartbeatConfig,
  normalizeSourcePoolConfig,
  rankSourcesByQuality,
} from './source-heartbeat';

export interface ApiSite {
  tvboxManaged?: boolean;
  /** Set only for approved TVBox Bridge sources; `api` is then an opaque bridge:// identity. */
  bridgeSourceId?: string;
  bridgeProvider?: 'legado' | 'supplement';
  bridgeRevision?: number;
  bridgeIdentity?: string;
  /** Owner allowed this Bridge site in automatic source selection. */
  bridgeAuto?: boolean;
  requestPolicy?: 'public' | 'configured';
  endpointRevision?: number;
  key: string;
  api: string;
  name: string;
  detail?: string;
  is_adult?: boolean; // 标记是否为成人资源
  disable_ad_filter?: boolean; // 该源不走 m3u8 广告过滤代理
  lastHeartbeatStatus?: 'valid' | 'invalid';
  lastHeartbeatLatencyMs?: number;
  lastHeartbeatSpeedMbps?: number;
  lastHeartbeatHeight?: number;
  qualitySamples?: number[];
  preferredMinHeight?: number;
  observedHeight?: number;
  cooling?: boolean;
  lastPeakSpeedMbps?: number;
  lastPeakAt?: string;
}

interface ConfigFileStruct {
  cache_time?: number;
  api_site?: {
    [key: string]: ApiSite;
  };
  custom_category?: {
    name?: string;
    type: 'movie' | 'tv';
    query: string;
  }[];
}

export const API_CONFIG = {
  search: {
    path: '?ac=videolist&wd=',
    pagePath: '?ac=videolist&wd={query}&pg={page}',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      Accept: 'application/json',
    },
  },
  detail: {
    path: '?ac=videolist&ids=',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      Accept: 'application/json',
    },
  },
};

// 在模块加载时根据环境决定配置来源
interface ConfigRuntime {
  cachedConfig?: AdminConfig;
  expiresAt: number;
  inFlight: Promise<AdminConfig> | null;
  generation: number;
  commit?: ReturnType<typeof createConfigCommit>;
}

const configGlobals = globalThis as typeof globalThis & {
  decoConfigRuntime?: ConfigRuntime;
};
const runtime: ConfigRuntime = (configGlobals.decoConfigRuntime ??= {
  expiresAt: 0,
  inFlight: null,
  generation: 0,
});
const CONFIG_CACHE_TTL_MS = 15_000;

function getDefaultSearchResultLoadMode(): SearchResultLoadMode {
  return process.env.NEXT_PUBLIC_SEARCH_RESULT_LOAD_MODE === 'pagination'
    ? 'pagination'
    : 'infinite';
}

function getDefaultRegistrationEnabled(): boolean {
  return process.env.NEXT_PUBLIC_ENABLE_REGISTRATION === 'true';
}

function getDefaultRegistrationUserGroup(): string {
  return process.env.DEFAULT_REGISTRATION_GROUP?.trim() || '';
}

function normalizeForComparison(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForComparison(item));
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, normalizeForComparison(item)]),
    );
  }

  return value;
}

function isConfigConsistent(
  expected: AdminConfig,
  actual: AdminConfig,
): boolean {
  return (
    JSON.stringify(normalizeForComparison(expected)) ===
    JSON.stringify(normalizeForComparison(actual))
  );
}

// 清除配置缓存，强制下次 getConfig() 重新从存储读取
export function invalidateConfigCache(): void {
  runtime.cachedConfig = undefined;
  runtime.expiresAt = 0;
  runtime.inFlight = null;
  runtime.generation += 1;
}

// All existing save callers share the same single-instance compare-and-save gate.
export const saveAdminConfigWithVerification = (runtime.commit ??=
  createConfigCommit(
    () => db.getAdminConfig(),
    saveVerifiedConfig,
    invalidateConfigCache,
  ));

async function saveVerifiedConfig(config: AdminConfig): Promise<AdminConfig> {
  await db.saveAdminConfig(config);
  invalidateConfigCache();

  const persistedConfig = await db.getAdminConfig();
  if (!persistedConfig) {
    throw new Error('配置写入失败：写入后读取为空');
  }

  if (!isConfigConsistent(config, persistedConfig)) {
    throw new Error('配置写入校验失败：写入后与提交内容不一致');
  }

  const checkedConfig = configSelfCheck(persistedConfig);
  if (!isConfigConsistent(checkedConfig, persistedConfig)) {
    await db.saveAdminConfig(checkedConfig);
    const checkedPersisted = await db.getAdminConfig();
    if (
      !checkedPersisted ||
      !isConfigConsistent(checkedConfig, checkedPersisted)
    ) {
      throw new Error('配置自检回写失败：写入后校验不一致');
    }
    runtime.cachedConfig = checkedPersisted;
    runtime.expiresAt = Date.now() + CONFIG_CACHE_TTL_MS;
    return checkedPersisted;
  }

  runtime.cachedConfig = persistedConfig;
  runtime.expiresAt = Date.now() + CONFIG_CACHE_TTL_MS;
  return persistedConfig;
}

// 从配置文件补充管理员配置
export function refineConfig(adminConfig: AdminConfig): AdminConfig {
  let fileConfig: ConfigFileStruct;
  try {
    fileConfig = JSON.parse(adminConfig.ConfigFile) as ConfigFileStruct;
  } catch {
    fileConfig = {} as ConfigFileStruct;
  }

  // 合并文件中的源信息
  const apiSitesFromFile = Object.entries(fileConfig.api_site || []);
  const currentApiSites = new Map(
    (adminConfig.SourceConfig || []).map((s) => [s.key, s]),
  );

  apiSitesFromFile.forEach(([key, site]) => {
    const existingSource = currentApiSites.get(key);
    if (existingSource) {
      // 如果已存在,只覆盖 name、api、detail、is_adult 和 from
      existingSource.name = site.name;
      existingSource.api = site.api;
      existingSource.detail = site.detail;
      existingSource.is_adult = site.is_adult || false;
      existingSource.from = 'config';
    } else {
      // 如果不存在,创建新条目
      currentApiSites.set(key, {
        key,
        name: site.name,
        api: site.api,
        detail: site.detail,
        is_adult: site.is_adult || false,
        from: 'config',
        disabled: false,
      });
    }
  });

  // 检查现有源是否在 fileConfig.api_site 中，如果不在则标记为 custom
  const apiSitesFromFileKey = new Set(apiSitesFromFile.map(([key]) => key));
  currentApiSites.forEach((source) => {
    if (!apiSitesFromFileKey.has(source.key)) {
      source.from = 'custom';
    }
  });

  // 将 Map 转换回数组
  adminConfig.SourceConfig = Array.from(currentApiSites.values());

  // 覆盖 CustomCategories
  const customCategoriesFromFile = fileConfig.custom_category || [];
  const currentCustomCategories = new Map(
    (adminConfig.CustomCategories || []).map((c) => [c.query + c.type, c]),
  );

  customCategoriesFromFile.forEach((category) => {
    const key = category.query + category.type;
    const existedCategory = currentCustomCategories.get(key);
    if (existedCategory) {
      existedCategory.name = category.name;
      existedCategory.query = category.query;
      existedCategory.type = category.type;
      existedCategory.from = 'config';
    } else {
      currentCustomCategories.set(key, {
        name: category.name,
        type: category.type,
        query: category.query,
        from: 'config',
        disabled: false,
      });
    }
  });

  // 检查现有 CustomCategories 是否在 fileConfig.custom_category 中，如果不在则标记为 custom
  const customCategoriesFromFileKeys = new Set(
    customCategoriesFromFile.map((c) => c.query + c.type),
  );
  currentCustomCategories.forEach((category) => {
    if (!customCategoriesFromFileKeys.has(category.query + category.type)) {
      category.from = 'custom';
    }
  });

  // 将 Map 转换回数组
  adminConfig.CustomCategories = Array.from(currentCustomCategories.values());

  return adminConfig;
}

async function getInitConfig(
  configFile: string,
  subConfig: {
    URL: string;
    AutoUpdate: boolean;
    LastCheck: string;
  } = {
    URL: '',
    AutoUpdate: false,
    LastCheck: '',
  },
): Promise<AdminConfig> {
  let cfgFile: ConfigFileStruct;
  try {
    cfgFile = JSON.parse(configFile) as ConfigFileStruct;
  } catch {
    cfgFile = {} as ConfigFileStruct;
  }
  const adminConfig: AdminConfig = {
    ConfigFile: configFile,
    ConfigSubscribtion: subConfig,
    SiteConfig: {
      SiteName: process.env.NEXT_PUBLIC_SITE_NAME || 'DecoTV',
      Announcement:
        process.env.ANNOUNCEMENT ||
        '本网站仅提供影视信息搜索服务，所有内容均来自第三方网站。本站不存储任何视频资源，不对任何内容的准确性、合法性、完整性负责。',
      SearchDownstreamMaxPage:
        Number(process.env.NEXT_PUBLIC_SEARCH_MAX_PAGE) || 5,
      SiteInterfaceCacheTime: cfgFile.cache_time || 7200,
      DoubanProxyType: process.env.NEXT_PUBLIC_DOUBAN_PROXY_TYPE || 'auto',
      DoubanProxy: process.env.NEXT_PUBLIC_DOUBAN_PROXY || '',
      DoubanImageProxyType:
        process.env.NEXT_PUBLIC_DOUBAN_IMAGE_PROXY_TYPE || 'auto',
      DoubanImageProxy: process.env.NEXT_PUBLIC_DOUBAN_IMAGE_PROXY || '',
      TmdbProxyType: process.env.TMDB_REVERSE_PROXY
        ? 'reverse'
        : process.env.TMDB_PROXY
          ? 'forward'
          : 'direct',
      TmdbProxy: process.env.TMDB_PROXY || '',
      TmdbReverseProxy: process.env.TMDB_REVERSE_PROXY || '',
      DisableYellowFilter:
        process.env.NEXT_PUBLIC_DISABLE_YELLOW_FILTER === 'true',
      FluidSearch: process.env.NEXT_PUBLIC_FLUID_SEARCH !== 'false',
      SearchResultLoadMode: getDefaultSearchResultLoadMode(),
    },
    UserConfig: {
      RegistrationEnabled: getDefaultRegistrationEnabled(),
      RegistrationDefaultUserGroup: getDefaultRegistrationUserGroup(),
      Users: [],
    },
    SourceConfig: [],
    SourceHeartbeatConfig: getDefaultSourceHeartbeatConfig(),
    CustomCategories: [],
    TMDBConfig: {
      ApiKey: process.env.TMDB_API_KEY || '',
      ProxyType: process.env.TMDB_REVERSE_PROXY
        ? 'reverse'
        : process.env.TMDB_PROXY
          ? 'forward'
          : 'direct',
      Proxy: process.env.TMDB_PROXY || '',
      ReverseProxy: process.env.TMDB_REVERSE_PROXY || '',
    },
    AdFilterConfig: {
      enabled: true,
    },
  };

  // 补充用户信息
  let userNames: string[] = [];
  try {
    userNames = await db.getAllUsers();
  } catch (e) {
    console.error('获取用户列表失败:', e);
  }
  const allUsers = userNames
    .filter((u) => u !== process.env.USERNAME)
    .map((u) => ({
      username: u,
      role: 'user',
      banned: false,
    }));
  allUsers.unshift({
    username: process.env.USERNAME!,
    role: 'owner',
    banned: false,
  });
  adminConfig.UserConfig.Users = allUsers as any;

  // 从配置文件中补充源信息
  Object.entries(cfgFile.api_site || []).forEach(([key, site]) => {
    adminConfig.SourceConfig.push({
      key: key,
      name: site.name,
      api: site.api,
      detail: site.detail,
      is_adult: site.is_adult || false,
      from: 'config',
      disabled: false,
    });
  });

  // 未提供配置文件源时，自动注入默认预设影视源
  if (adminConfig.SourceConfig.length === 0) {
    adminConfig.SourceConfig = cloneDefaultPresetVideoSources();
  }

  // 从配置文件中补充自定义分类信息
  cfgFile.custom_category?.forEach((category) => {
    adminConfig.CustomCategories.push({
      name: category.name || category.query,
      type: category.type,
      query: category.query,
      from: 'config',
      disabled: false,
    });
  });

  return adminConfig;
}

/**
 * 获取本地模式的默认配置（无数据库时使用）
 * 这个配置可以让管理页面正常渲染，用户可以在浏览器 localStorage 中保存配置
 */
export function getLocalModeConfig(): AdminConfig {
  const adminConfig: AdminConfig = {
    ConfigFile: '',
    ConfigSubscribtion: {
      URL: '',
      AutoUpdate: false,
      LastCheck: '',
    },
    SiteConfig: {
      SiteName: process.env.NEXT_PUBLIC_SITE_NAME || 'DecoTV',
      Announcement:
        process.env.ANNOUNCEMENT ||
        '本网站仅提供影视信息搜索服务，所有内容均来自第三方网站。本站不存储任何视频资源，不对任何内容的准确性、合法性、完整性负责。',
      SearchDownstreamMaxPage:
        Number(process.env.NEXT_PUBLIC_SEARCH_MAX_PAGE) || 5,
      SiteInterfaceCacheTime: 7200,
      DoubanProxyType: process.env.NEXT_PUBLIC_DOUBAN_PROXY_TYPE || 'auto',
      DoubanProxy: process.env.NEXT_PUBLIC_DOUBAN_PROXY || '',
      DoubanImageProxyType:
        process.env.NEXT_PUBLIC_DOUBAN_IMAGE_PROXY_TYPE || 'auto',
      DoubanImageProxy: process.env.NEXT_PUBLIC_DOUBAN_IMAGE_PROXY || '',
      TmdbProxyType: process.env.TMDB_REVERSE_PROXY
        ? 'reverse'
        : process.env.TMDB_PROXY
          ? 'forward'
          : 'direct',
      TmdbProxy: process.env.TMDB_PROXY || '',
      TmdbReverseProxy: process.env.TMDB_REVERSE_PROXY || '',
      DisableYellowFilter:
        process.env.NEXT_PUBLIC_DISABLE_YELLOW_FILTER === 'true',
      FluidSearch: process.env.NEXT_PUBLIC_FLUID_SEARCH !== 'false',
      SearchResultLoadMode: getDefaultSearchResultLoadMode(),
    },
    UserConfig: {
      RegistrationEnabled: getDefaultRegistrationEnabled(),
      RegistrationDefaultUserGroup: getDefaultRegistrationUserGroup(),
      Users: [
        {
          username: process.env.USERNAME || 'admin',
          role: 'owner',
          banned: false,
        },
      ],
    },
    SourceConfig: cloneDefaultPresetVideoSources(),
    SourceHeartbeatConfig: getDefaultSourceHeartbeatConfig(),
    CustomCategories: [],
    TMDBConfig: {
      ApiKey: process.env.TMDB_API_KEY || '',
      ProxyType: process.env.TMDB_REVERSE_PROXY
        ? 'reverse'
        : process.env.TMDB_PROXY
          ? 'forward'
          : 'direct',
      Proxy: process.env.TMDB_PROXY || '',
      ReverseProxy: process.env.TMDB_REVERSE_PROXY || '',
    },
    AdFilterConfig: {
      enabled: true,
    },
  };
  return adminConfig;
}

async function loadConfigFromStorage(generation: number): Promise<AdminConfig> {
  let adminConfig: AdminConfig | null = null;
  try {
    adminConfig = await db.getAdminConfig();
  } catch (e) {
    console.error('获取管理员配置失败:', e);
    if (runtime.cachedConfig) {
      return runtime.cachedConfig;
    }
  }

  if (generation !== runtime.generation) return getConfig();

  // db 中无配置，执行一次初始化
  if (!adminConfig) {
    const initConfig = await getInitConfig('');
    return saveAdminConfigWithVerification(initConfig);
  }

  const originalConfigSnapshot = JSON.stringify(
    normalizeForComparison(adminConfig),
  );
  const checkedConfig = configSelfCheck(adminConfig);
  if (
    JSON.stringify(normalizeForComparison(checkedConfig)) !==
    originalConfigSnapshot
  ) {
    return saveAdminConfigWithVerification(checkedConfig);
  }

  runtime.cachedConfig = checkedConfig;
  runtime.expiresAt = Date.now() + CONFIG_CACHE_TTL_MS;
  return checkedConfig;
}

// The config is plain JSON (it is stored as JSON), so a JSON round-trip is
// a full deep copy.
function cloneConfig(config: AdminConfig): AdminConfig {
  return JSON.parse(JSON.stringify(config)) as AdminConfig;
}

// Callers (admin routes in particular) mutate the returned config in place
// before saving, so every caller gets its own copy of the cached object.
export async function getConfig(): Promise<AdminConfig> {
  if (runtime.cachedConfig && Date.now() < runtime.expiresAt) {
    return cloneConfig(runtime.cachedConfig);
  }

  if (!runtime.inFlight) {
    const promise = loadConfigFromStorage(runtime.generation).finally(() => {
      if (runtime.inFlight === promise) {
        runtime.inFlight = null;
      }
    });
    runtime.inFlight = promise;
  }

  return cloneConfig(await runtime.inFlight);
}

export function configSelfCheck(adminConfig: AdminConfig): AdminConfig {
  if (!adminConfig.SiteConfig) {
    adminConfig.SiteConfig = getLocalModeConfig().SiteConfig;
  }

  if (typeof adminConfig.SiteConfig.DoubanProxyType !== 'string') {
    adminConfig.SiteConfig.DoubanProxyType =
      process.env.NEXT_PUBLIC_DOUBAN_PROXY_TYPE || 'auto';
  }

  if (typeof adminConfig.SiteConfig.DoubanProxy !== 'string') {
    adminConfig.SiteConfig.DoubanProxy =
      process.env.NEXT_PUBLIC_DOUBAN_PROXY || '';
  }

  if (typeof adminConfig.SiteConfig.DoubanImageProxyType !== 'string') {
    adminConfig.SiteConfig.DoubanImageProxyType =
      process.env.NEXT_PUBLIC_DOUBAN_IMAGE_PROXY_TYPE || 'auto';
  }

  if (typeof adminConfig.SiteConfig.DoubanImageProxy !== 'string') {
    adminConfig.SiteConfig.DoubanImageProxy =
      process.env.NEXT_PUBLIC_DOUBAN_IMAGE_PROXY || '';
  }

  if (!adminConfig.SiteConfig.TmdbProxyType) {
    adminConfig.SiteConfig.TmdbProxyType = process.env.TMDB_REVERSE_PROXY
      ? 'reverse'
      : process.env.TMDB_PROXY
        ? 'forward'
        : 'direct';
  }

  if (typeof adminConfig.SiteConfig.TmdbProxy !== 'string') {
    adminConfig.SiteConfig.TmdbProxy = process.env.TMDB_PROXY || '';
  }

  if (typeof adminConfig.SiteConfig.TmdbReverseProxy !== 'string') {
    adminConfig.SiteConfig.TmdbReverseProxy =
      process.env.TMDB_REVERSE_PROXY || '';
  }

  // 确保必要的属性存在和初始化
  if (
    adminConfig.SiteConfig.SearchResultLoadMode !== 'pagination' &&
    adminConfig.SiteConfig.SearchResultLoadMode !== 'infinite'
  ) {
    adminConfig.SiteConfig.SearchResultLoadMode =
      getDefaultSearchResultLoadMode();
  }

  if (!adminConfig.UserConfig) {
    adminConfig.UserConfig = {
      RegistrationEnabled: getDefaultRegistrationEnabled(),
      RegistrationDefaultUserGroup: getDefaultRegistrationUserGroup(),
      Users: [],
    };
  }
  if (typeof adminConfig.UserConfig.RegistrationEnabled !== 'boolean') {
    adminConfig.UserConfig.RegistrationEnabled =
      getDefaultRegistrationEnabled();
  }
  if (typeof adminConfig.UserConfig.RegistrationDefaultUserGroup !== 'string') {
    adminConfig.UserConfig.RegistrationDefaultUserGroup =
      getDefaultRegistrationUserGroup();
  }
  if (
    !adminConfig.UserConfig.Users ||
    !Array.isArray(adminConfig.UserConfig.Users)
  ) {
    adminConfig.UserConfig.Users = [];
  }
  if (!adminConfig.SourceConfig || !Array.isArray(adminConfig.SourceConfig)) {
    adminConfig.SourceConfig = [];
  }
  if (
    !adminConfig.CustomCategories ||
    !Array.isArray(adminConfig.CustomCategories)
  ) {
    adminConfig.CustomCategories = [];
  }

  if (!adminConfig.TMDBConfig || typeof adminConfig.TMDBConfig !== 'object') {
    adminConfig.TMDBConfig = {
      ApiKey: process.env.TMDB_API_KEY || '',
      ProxyType: process.env.TMDB_REVERSE_PROXY
        ? 'reverse'
        : process.env.TMDB_PROXY
          ? 'forward'
          : 'direct',
      Proxy: process.env.TMDB_PROXY || '',
      ReverseProxy: process.env.TMDB_REVERSE_PROXY || '',
    };
  }

  if (adminConfig.SourceHeartbeatConfig !== undefined) {
    adminConfig.SourceHeartbeatConfig = normalizeSourceHeartbeatConfig(
      adminConfig.SourceHeartbeatConfig,
    );
  }

  if (adminConfig.SourcePoolConfig !== undefined) {
    adminConfig.SourcePoolConfig = normalizeSourcePoolConfig(
      adminConfig.SourcePoolConfig,
    );
  }
  if (
    adminConfig.SourcePool !== undefined &&
    !Array.isArray(adminConfig.SourcePool)
  ) {
    adminConfig.SourcePool = [];
  }

  // 站长变更自检
  const ownerUser = process.env.USERNAME;

  // 去重
  const seenUsernames = new Set<string>();
  adminConfig.UserConfig.Users = adminConfig.UserConfig.Users.filter((user) => {
    if (seenUsernames.has(user.username)) {
      return false;
    }
    seenUsernames.add(user.username);
    return true;
  });
  // 过滤站长
  const originOwnerCfg = adminConfig.UserConfig.Users.find(
    (u) => u.username === ownerUser,
  );
  adminConfig.UserConfig.Users = adminConfig.UserConfig.Users.filter(
    (user) => user.username !== ownerUser,
  );
  // 其他用户不得拥有 owner 权限
  adminConfig.UserConfig.Users.forEach((user) => {
    if (user.role === 'owner') {
      user.role = 'user';
    }
  });
  // 重新添加回站长
  adminConfig.UserConfig.Users.unshift({
    username: ownerUser!,
    role: 'owner',
    banned: false,
    enabledApis: originOwnerCfg?.enabledApis || undefined,
    tags: originOwnerCfg?.tags || undefined,
  });

  // 采集源去重
  const seenSourceKeys = new Set<string>();
  adminConfig.SourceConfig = adminConfig.SourceConfig.filter((source) => {
    if (seenSourceKeys.has(source.key)) {
      return false;
    }
    seenSourceKeys.add(source.key);
    return true;
  });

  // 自定义分类去重
  const seenCustomCategoryKeys = new Set<string>();
  adminConfig.CustomCategories = adminConfig.CustomCategories.filter(
    (category) => {
      if (seenCustomCategoryKeys.has(category.query + category.type)) {
        return false;
      }
      seenCustomCategoryKeys.add(category.query + category.type);
      return true;
    },
  );

  return adminConfig;
}

export async function resetConfig() {
  let originConfig: AdminConfig | null = null;
  try {
    originConfig = await db.getAdminConfig();
  } catch (e) {
    console.error('获取管理员配置失败:', e);
  }
  if (!originConfig) {
    originConfig = {} as AdminConfig;
  }
  const adminConfig = await getInitConfig(
    originConfig.ConfigFile,
    originConfig.ConfigSubscribtion,
  );
  await saveAdminConfigWithVerification(adminConfig);

  return;
}

export async function getCacheTime(): Promise<number> {
  const config = await getConfig();
  return config.SiteConfig.SiteInterfaceCacheTime || 7200;
}

export function toApiSite(
  s: Pick<
    AdminConfig['SourceConfig'][number],
    | 'key'
    | 'tvboxManaged'
    | 'subscriptionManaged'
    | 'addedByPool'
    | 'endpointRevision'
    | 'name'
    | 'api'
    | 'detail'
    | 'is_adult'
    | 'disable_ad_filter'
    | 'lastHeartbeatStatus'
    | 'lastHeartbeatLatencyMs'
    | 'lastHeartbeatSpeedMbps'
    | 'lastHeartbeatHeight'
    | 'qualitySamples'
    | 'lastPeakSpeedMbps'
    | 'lastPeakAt'
  >,
): ApiSite {
  return {
    key: s.key,
    tvboxManaged: s.tvboxManaged,
    requestPolicy:
      s.tvboxManaged || s.subscriptionManaged || s.addedByPool
        ? 'public'
        : 'configured',
    endpointRevision: s.endpointRevision,
    name: s.name,
    api: s.api,
    detail: s.detail,
    is_adult: s.is_adult,
    disable_ad_filter: s.disable_ad_filter,
    lastHeartbeatStatus: s.lastHeartbeatStatus,
    lastHeartbeatLatencyMs: s.lastHeartbeatLatencyMs,
    lastHeartbeatSpeedMbps: s.lastHeartbeatSpeedMbps,
    lastHeartbeatHeight: s.lastHeartbeatHeight,
    qualitySamples: s.qualitySamples,
    lastPeakSpeedMbps: s.lastPeakSpeedMbps,
    lastPeakAt: s.lastPeakAt,
    ...playbackRuntime.hints(s.key),
  };
}

/**
 * 用户可用的源 key 白名单；返回 null 表示不受限（能访问全部源）。
 * 优先用户自己的 enabledApis，其次用户标签的 enabledApis。
 */
export function getUserEnabledApiKeys(
  config: AdminConfig,
  user?: string,
): Set<string> | null {
  if (!user) return null;

  const userConfig = config.UserConfig.Users.find((u) => u.username === user);
  if (!userConfig) return null;

  if (userConfig.enabledApis && userConfig.enabledApis.length > 0) {
    return new Set(userConfig.enabledApis);
  }

  if (userConfig.tags && userConfig.tags.length > 0 && config.UserConfig.Tags) {
    const enabledApisFromTags = new Set<string>();

    // 遍历用户的所有 tags，收集对应的 enabledApis
    userConfig.tags.forEach((tagName) => {
      const tagConfig = config.UserConfig.Tags?.find((t) => t.name === tagName);
      if (tagConfig && tagConfig.enabledApis) {
        tagConfig.enabledApis.forEach((apiKey) =>
          enabledApisFromTags.add(apiKey),
        );
      }
    });

    if (enabledApisFromTags.size > 0) return enabledApisFromTags;
  }

  return null;
}

export async function getAvailableApiSites(user?: string): Promise<ApiSite[]> {
  const config = await getConfig();
  const allApiSites = rankSourcesByQuality(
    config.SourceConfig.filter(
      (s) => !s.disabled && !s.subscriptionSuspended,
    ).map((source) => ({
      ...toApiSite(source),
      preferredMinHeight: config.SiteConfig.PreferredMinHeight ?? 720,
    })),
  );

  const allowed = getUserEnabledApiKeys(config, user);
  return allowed ? allApiSites.filter((s) => allowed.has(s.key)) : allApiSites;
}

export async function setCachedConfig(config: AdminConfig) {
  runtime.cachedConfig = config;
  runtime.expiresAt = Date.now() + CONFIG_CACHE_TTL_MS;
}
