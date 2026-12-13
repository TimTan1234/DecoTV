/* eslint-disable no-console, react-hooks/exhaustive-deps */

'use client';

import {
  AlertCircle,
  AlertTriangle,
  Database,
  FileText,
  FolderOpen,
  Settings,
  Users,
  Video,
} from 'lucide-react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

import { AdminConfig } from '@/lib/admin.types';
import { countActiveValidSources } from '@/lib/source-heartbeat';

import {
  AlertModal,
  showError,
  showSuccess,
  useAlertModal,
} from '@/components/admin/AlertModal';
import { CollapsibleTab } from '@/components/admin/CollapsibleTab';
import { buttonStyles } from '@/components/admin/styles';
import { useLoadingState } from '@/components/admin/useLoadingState';
import PageLayout from '@/components/PageLayout';

const DataMigration = dynamic(
  () => import('../../components/DataMigration').then((mod) => mod.default),
  { ssr: false },
);

const ConfigFileComponent = dynamic(
  () =>
    import('@/components/admin/ConfigFileComponent').then((mod) => mod.default),
  { ssr: false },
);

const SiteConfigComponent = dynamic(
  () =>
    import('@/components/admin/SiteConfigComponent').then((mod) => mod.default),
  { ssr: false },
);

const UserConfig = dynamic(
  () => import('@/components/admin/UserConfig').then((mod) => mod.default),
  { ssr: false },
);

const VideoSourceConfig = dynamic(
  () =>
    import('@/components/admin/VideoSourceConfig').then((mod) => mod.default),
  { ssr: false },
);

const CategoryConfig = dynamic(
  () => import('@/components/admin/CategoryConfig').then((mod) => mod.default),
  { ssr: false },
);

function AdminPageClient() {
  const router = useRouter();
  const { alertModal, showAlert, hideAlert } = useAlertModal();
  const { isLoading, withLoading } = useLoadingState();
  const [config, setConfig] = useState<AdminConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [role, setRole] = useState<'owner' | 'admin' | null>(null);
  const [storageMode, setStorageMode] = useState<'cloud' | 'local'>('cloud'); // 存储模式
  const [showResetConfigModal, setShowResetConfigModal] = useState(false);
  const [expandedTabs, setExpandedTabs] = useState<{ [key: string]: boolean }>({
    userConfig: false,
    videoSource: false,
    siteConfig: false,
    categoryConfig: false,
    configFile: false,
    dataMigration: false,
  });

  // localStorage 键名常量
  const LOCAL_CONFIG_KEY = 'decotv_admin_config';

  // 从 localStorage 读取配置
  const loadLocalConfig = useCallback((): AdminConfig | null => {
    try {
      const stored = localStorage.getItem(LOCAL_CONFIG_KEY);
      if (stored) {
        return JSON.parse(stored) as AdminConfig;
      }
    } catch (e) {
      console.error('读取本地配置失败:', e);
    }
    return null;
  }, []);

  // 保存配置到 localStorage
  const saveLocalConfig = useCallback((configToSave: AdminConfig) => {
    try {
      localStorage.setItem(LOCAL_CONFIG_KEY, JSON.stringify(configToSave));
      return true;
    } catch (e) {
      console.error('保存本地配置失败:', e);
      return false;
    }
  }, []);

  // 获取管理员配置
  // showLoading 用于控制是否在请求期间显示整体加载骨架。
  const fetchConfig = useCallback(
    async (showLoading = false) => {
      try {
        if (showLoading) {
          setLoading(true);
        }

        const response = await fetch(`/api/admin/config`);
        const data = await response.json();

        if (!response.ok) {
          throw new Error(`获取配置失败: ${data.error || response.statusText}`);
        }

        // 检查存储模式
        const mode = data.storageMode || 'cloud';
        setStorageMode(mode);

        let finalConfig = data.Config;

        // 如果是本地模式，尝试从 localStorage 读取并合并配置
        if (mode === 'local') {
          const localConfig = loadLocalConfig();
          if (localConfig) {
            // 用 localStorage 中的配置覆盖 API 返回的默认配置
            finalConfig = localConfig;
          }
        }

        setConfig(finalConfig);
        setRole(data.Role);
        // 成功时清除之前的错误状态
        setError(null);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '获取配置失败';
        console.error('Admin config fetch error:', err);
        showError(msg, showAlert);
        setError(msg);
      } finally {
        if (showLoading) {
          setLoading(false);
        }
      }
    },
    [loadLocalConfig],
  );

  const refreshConfigAfterMutation = useCallback(async () => {
    await fetchConfig();
    router.refresh();
  }, [fetchConfig, router]);

  // 同步配置到后端内存（本地模式专用）
  const syncConfigToBackend = useCallback(async (configToSync: AdminConfig) => {
    try {
      const response = await fetch('/api/admin/config/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: configToSync }),
      });
      if (!response.ok) {
        console.warn('同步配置到后端失败');
      } else {
        console.log('[本地模式] 配置已同步到后端内存');
      }
    } catch (e) {
      console.warn('同步配置到后端失败:', e);
    }
  }, []);

  // 当配置变化且是本地模式时，自动同步到 localStorage 和后端
  useEffect(() => {
    if (storageMode === 'local' && config) {
      saveLocalConfig(config);
      // 同时同步到后端内存，确保搜索和播放功能正常工作
      syncConfigToBackend(config);
    }
  }, [config, storageMode, saveLocalConfig, syncConfigToBackend]);

  // 直接更新配置（用于本地模式下的子组件）
  const updateConfig = useCallback(
    (updater: (prev: AdminConfig | null) => AdminConfig | null) => {
      setConfig(updater);
    },
    [],
  );

  useEffect(() => {
    // 首次加载时显示骨架
    fetchConfig(true);
  }, [fetchConfig]);

  // 有效视频源数量偏低检测（进入后台时弹出一次警告 + 顶部常驻横幅）
  const activeVideoSourceCount = useMemo(
    () => countActiveValidSources(config?.SourceConfig || []),
    [config?.SourceConfig],
  );
  const minValidVideoSources =
    config?.SourceHeartbeatConfig?.minValidSources ?? 3;
  const isLowValidSources = Boolean(
    config && activeVideoSourceCount < minValidVideoSources,
  );
  const lowSourceAlertShownRef = useRef(false);

  useEffect(() => {
    if (!config || loading) return;
    if (isLowValidSources && !lowSourceAlertShownRef.current) {
      lowSourceAlertShownRef.current = true;
      showAlert({
        type: 'warning',
        title: '⚠️ 有效视频源数量偏低',
        message: `当前仅剩 ${activeVideoSourceCount} 个有效视频源（低于告警阈值 ${minValidVideoSources} 个）。建议在「视频源配置」中运行心跳检测、导入预设源或补充新的可用视频源。`,
      });
    } else if (!isLowValidSources) {
      lowSourceAlertShownRef.current = false;
    }
  }, [
    config,
    loading,
    isLowValidSources,
    activeVideoSourceCount,
    minValidVideoSources,
  ]);

  // 切换标签展开状态
  const toggleTab = (tabKey: string) => {
    setExpandedTabs((prev) => ({
      ...prev,
      [tabKey]: !prev[tabKey],
    }));
  };

  // 新增: 重置配置处理函数
  const handleResetConfig = () => {
    setShowResetConfigModal(true);
  };

  const handleConfirmResetConfig = async () => {
    await withLoading('resetConfig', async () => {
      try {
        const response = await fetch(`/api/admin/reset`);
        if (!response.ok) {
          throw new Error(`重置失败: ${response.status}`);
        }
        showSuccess('重置成功，请刷新页面！', showAlert);
        await refreshConfigAfterMutation();
        setShowResetConfigModal(false);
      } catch (err) {
        showError(err instanceof Error ? err.message : '重置失败', showAlert);
        throw err;
      }
    });
  };

  // Escape 键关闭重置配置弹窗
  useEffect(() => {
    if (!showResetConfigModal) return;
    const handleKeyDown = (e: { key: string }) => {
      if (e.key === 'Escape') {
        setShowResetConfigModal(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showResetConfigModal]);

  if (loading) {
    return (
      <PageLayout activePath='/admin'>
        <div className='px-2 sm:px-10 py-4 sm:py-8'>
          <div className='max-w-[95%] mx-auto'>
            <h1 className='text-2xl font-bold text-[var(--ink-primary)] mb-8'>
              管理员设置
            </h1>
            <div className='space-y-4'>
              {Array.from({ length: 3 }).map((_, index) => (
                <div
                  key={index}
                  className='h-20 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-2xl animate-pulse'
                />
              ))}
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  if (error) {
    // 显示错误信息，而不是返回空白
    return (
      <PageLayout activePath='/admin'>
        <div className='px-2 sm:px-10 py-4 sm:py-8'>
          <div className='max-w-[95%] mx-auto'>
            <h1 className='text-2xl font-bold text-[var(--ink-primary)] mb-8'>
              管理员设置
            </h1>
            <div className='p-6 bg-red-500/10 rounded-2xl border border-red-500/30'>
              <div className='flex items-start gap-3'>
                <AlertCircle className='w-6 h-6 text-red-400 shrink-0 mt-0.5' />
                <div className='flex-1'>
                  <h3 className='text-lg font-semibold text-red-300 mb-2'>
                    加载失败
                  </h3>
                  <p className='text-red-200 mb-4'>{error}</p>
                  <div className='text-sm text-red-300/90 mb-4'>
                    <p className='mb-2'>可能的原因：</p>
                    <ul className='list-disc list-inside space-y-1'>
                      <li>数据库连接失败（请检查 Redis/Upstash 配置）</li>
                      <li>权限不足（需要 owner 或 admin 角色）</li>
                      <li>网络连接问题</li>
                    </ul>
                  </div>
                  <button
                    type='button'
                    onClick={() => {
                      setError(null);
                      fetchConfig(true);
                    }}
                    className={buttonStyles.danger}
                  >
                    重试
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  return (
    <PageLayout activePath='/admin'>
      <div className='px-2 sm:px-10 py-4 sm:py-8'>
        <div className='max-w-[95%] mx-auto'>
          {/* 本地模式警告提示 */}
          {storageMode === 'local' && (
            <div className='mb-6 p-4 bg-amber-500/10 rounded-2xl border border-amber-500/30'>
              <div className='flex items-start gap-3'>
                <AlertTriangle className='w-5 h-5 text-amber-400 shrink-0 mt-0.5' />
                <div className='flex-1'>
                  <h4 className='text-sm font-semibold text-amber-300 mb-1'>
                    本地存储模式
                  </h4>
                  <p className='text-sm text-amber-200/90'>
                    未检测到云端数据库（Redis/Upstash），当前配置将仅保存在您的浏览器缓存中。
                    <span className='font-medium text-amber-100'>
                      清除浏览器数据后配置将丢失。
                    </span>
                    如需持久化存储，请配置 Redis 或 Upstash 数据库。
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* 有效视频源数量偏低警告横幅 */}
          {isLowValidSources && (
            <div className='mb-6 p-4 bg-red-500/10 rounded-2xl border border-red-500/30'>
              <div className='flex flex-col sm:flex-row sm:items-center justify-between gap-3'>
                <div className='flex items-start gap-3'>
                  <AlertTriangle className='w-5 h-5 text-red-400 shrink-0 mt-0.5' />
                  <div>
                    <h4 className='text-sm font-semibold text-red-300 mb-0.5'>
                      有效视频源数量偏低（当前 {activeVideoSourceCount} / 阈值{' '}
                      {minValidVideoSources}）
                    </h4>
                    <p className='text-sm text-red-200/90'>
                      当前可用视频源少于设定阈值，可能影响搜索与播放体验。请检查心跳状态或补充新的视频源。
                    </p>
                  </div>
                </div>
                <button
                  type='button'
                  onClick={() =>
                    setExpandedTabs((prev) => ({ ...prev, videoSource: true }))
                  }
                  className={`shrink-0 ${buttonStyles.danger}`}
                >
                  前往视频源配置
                </button>
              </div>
            </div>
          )}

          {/* 标题 + 重置配置按钮 */}
          <div className='flex items-center gap-2 mb-8'>
            <h1 className='text-2xl font-bold text-[var(--ink-primary)]'>
              管理员设置
            </h1>
            {config && role === 'owner' && (
              <button
                type='button'
                onClick={handleResetConfig}
                className={`px-3 py-1 text-xs rounded-md transition-colors ${buttonStyles.dangerSmall}`}
              >
                重置配置
              </button>
            )}
          </div>

          {/* 配置文件标签 - 仅站长可见 */}
          {role === 'owner' && (
            <CollapsibleTab
              title='配置文件'
              icon={
                <FileText size={20} className='text-[var(--ink-secondary)]' />
              }
              isExpanded={expandedTabs.configFile}
              onToggle={() => toggleTab('configFile')}
            >
              <ConfigFileComponent
                config={config}
                refreshConfig={refreshConfigAfterMutation}
                storageMode={storageMode}
                updateConfig={updateConfig}
              />
            </CollapsibleTab>
          )}

          {/* 站点配置标签 */}
          <CollapsibleTab
            title='站点配置'
            icon={
              <Settings size={20} className='text-[var(--ink-secondary)]' />
            }
            isExpanded={expandedTabs.siteConfig}
            onToggle={() => toggleTab('siteConfig')}
          >
            <SiteConfigComponent
              config={config}
              refreshConfig={refreshConfigAfterMutation}
            />
          </CollapsibleTab>

          <div className='space-y-4'>
            {/* 用户配置标签 */}
            <CollapsibleTab
              title='用户配置'
              icon={<Users size={20} className='text-[var(--ink-secondary)]' />}
              isExpanded={expandedTabs.userConfig}
              onToggle={() => toggleTab('userConfig')}
            >
              <UserConfig
                config={config}
                role={role}
                storageMode={storageMode}
                refreshConfig={refreshConfigAfterMutation}
              />
            </CollapsibleTab>

            {/* 视频源配置标签 */}
            <CollapsibleTab
              title='视频源配置'
              icon={<Video size={20} className='text-[var(--ink-secondary)]' />}
              isExpanded={expandedTabs.videoSource}
              onToggle={() => toggleTab('videoSource')}
            >
              <VideoSourceConfig
                config={config}
                refreshConfig={refreshConfigAfterMutation}
                storageMode={storageMode}
                isOwner={role === 'owner'}
                updateConfig={updateConfig}
              />
            </CollapsibleTab>

            {/* 分类配置标签 */}
            <CollapsibleTab
              title='分类配置'
              icon={
                <FolderOpen size={20} className='text-[var(--ink-secondary)]' />
              }
              isExpanded={expandedTabs.categoryConfig}
              onToggle={() => toggleTab('categoryConfig')}
            >
              <CategoryConfig
                config={config}
                refreshConfig={refreshConfigAfterMutation}
              />
            </CollapsibleTab>

            {/* 数据迁移标签 - 仅站长可见 */}
            {role === 'owner' && (
              <CollapsibleTab
                title='数据迁移'
                icon={
                  <Database size={20} className='text-[var(--ink-secondary)]' />
                }
                isExpanded={expandedTabs.dataMigration}
                onToggle={() => toggleTab('dataMigration')}
              >
                <DataMigration onRefreshConfig={refreshConfigAfterMutation} />
              </CollapsibleTab>
            )}
          </div>
        </div>
      </div>

      {/* 通用弹窗组件 */}
      <AlertModal
        isOpen={alertModal.isOpen}
        onClose={hideAlert}
        type={alertModal.type}
        title={alertModal.title}
        message={alertModal.message}
        timer={alertModal.timer}
        showConfirm={alertModal.showConfirm}
      />

      {/* 重置配置确认弹窗 */}
      {showResetConfigModal &&
        createPortal(
          <div
            className='fixed inset-0 bg-black/65 backdrop-blur-sm z-50 flex items-center justify-center p-4'
            onClick={() => setShowResetConfigModal(false)}
          >
            <div
              role='dialog'
              aria-modal='true'
              aria-label='确认重置配置'
              className='bg-[var(--bg-elevated)] backdrop-blur-xl border border-[var(--border-strong)] rounded-2xl shadow-[0_24px_64px_rgba(0,0,0,0.6)] max-w-2xl w-full'
              onClick={(e) => e.stopPropagation()}
            >
              <div className='p-6'>
                <div className='flex items-center justify-between mb-6'>
                  <h3 className='text-xl font-semibold text-[var(--ink-primary)]'>
                    确认重置配置
                  </h3>
                  <button
                    type='button'
                    aria-label='关闭'
                    onClick={() => setShowResetConfigModal(false)}
                    className='rounded-lg p-1.5 text-[var(--ink-secondary)] hover:bg-white/[0.08] hover:text-[var(--ink-primary)] transition-colors'
                  >
                    <svg
                      className='w-5 h-5'
                      fill='none'
                      stroke='currentColor'
                      viewBox='0 0 24 24'
                      aria-hidden='true'
                    >
                      <path
                        strokeLinecap='round'
                        strokeLinejoin='round'
                        strokeWidth={2}
                        d='M6 18L18 6M6 6l12 12'
                      />
                    </svg>
                  </button>
                </div>

                <div className='mb-6'>
                  <div className='bg-amber-500/10 border border-amber-500/30 rounded-xl p-4 mb-4'>
                    <div className='flex items-center space-x-2 mb-2'>
                      <svg
                        className='w-5 h-5 text-amber-400'
                        fill='none'
                        stroke='currentColor'
                        viewBox='0 0 24 24'
                        aria-hidden='true'
                      >
                        <path
                          strokeLinecap='round'
                          strokeLinejoin='round'
                          strokeWidth={2}
                          d='M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z'
                        />
                      </svg>
                      <span className='text-sm font-medium text-amber-300'>
                        危险操作警告
                      </span>
                    </div>
                    <p className='text-sm text-amber-200/90'>
                      此操作将重置用户封禁和管理员设置、自定义视频源，站点配置将重置为默认值，是否继续？
                    </p>
                  </div>
                </div>

                {/* 操作按钮 */}
                <div className='flex justify-end space-x-3'>
                  <button
                    type='button'
                    onClick={() => setShowResetConfigModal(false)}
                    className={`px-6 py-2.5 text-sm font-medium ${buttonStyles.secondary}`}
                  >
                    取消
                  </button>
                  <button
                    type='button'
                    onClick={handleConfirmResetConfig}
                    disabled={isLoading('resetConfig')}
                    className={`px-6 py-2.5 text-sm font-medium ${
                      isLoading('resetConfig')
                        ? buttonStyles.disabled
                        : buttonStyles.danger
                    }`}
                  >
                    {isLoading('resetConfig') ? '重置中...' : '确认重置'}
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </PageLayout>
  );
}

export default function AdminPage() {
  return (
    <Suspense>
      <AdminPageClient />
    </Suspense>
  );
}
