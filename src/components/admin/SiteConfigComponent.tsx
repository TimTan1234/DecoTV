/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion */

'use client';

import { Check, ChevronDown, ExternalLink } from 'lucide-react';
import { useEffect, useState } from 'react';

import { AdminConfig } from '@/lib/admin.types';

import {
  AlertModal,
  showError,
  showSuccess,
  useAlertModal,
} from './AlertModal';
import { buttonStyles } from './styles';
import type { SiteConfig } from './types';
import { useLoadingState } from './useLoadingState';

// 站点配置组件
const SiteConfigComponent = ({
  config,
  refreshConfig,
}: {
  config: AdminConfig | null;
  refreshConfig: () => Promise<void>;
}) => {
  const { alertModal, showAlert, hideAlert } = useAlertModal();
  const { isLoading, withLoading } = useLoadingState();
  const [siteSettings, setSiteSettings] = useState<SiteConfig>({
    SiteName: '',
    Announcement: '',
    SearchDownstreamMaxPage: 1,
    SiteInterfaceCacheTime: 7200,
    DoubanProxyType: 'auto',
    DoubanProxy: '',
    DoubanImageProxyType: 'auto',
    DoubanImageProxy: '',
    TmdbApiKey: '',
    TmdbProxyType: 'direct',
    TmdbProxy: '',
    TmdbReverseProxy: '',
    DisableYellowFilter: false,
    PreferredMinHeight: 720,
    FluidSearch: true,
    SearchResultLoadMode: 'infinite',
    LoginBackground: 'https://pan.yyds.nyc.mn/background.png',
  });

  // 广告过滤总开关（独立于 SiteConfig，立即保存到 /api/admin/adfilter）
  const [adFilterEnabled, setAdFilterEnabled] = useState(true);
  const [adFilterSaving, setAdFilterSaving] = useState(false);

  // 豆瓣数据源相关状态
  const [isDoubanDropdownOpen, setIsDoubanDropdownOpen] = useState(false);
  const [isDoubanImageProxyDropdownOpen, setIsDoubanImageProxyDropdownOpen] =
    useState(false);
  const [doubanDataTestResult, setDoubanDataTestResult] = useState('');
  const [doubanImageTestResult, setDoubanImageTestResult] = useState('');

  // 豆瓣数据源选项
  const doubanDataSourceOptions = [
    { value: 'auto', label: '智能自动（推荐）' },
    { value: 'direct', label: '直连（服务器直接请求豆瓣）' },
    { value: 'server', label: '服务器代理' },
    { value: 'cors-proxy-zwei', label: 'Cors Proxy By Zwei' },
    {
      value: 'cmliussss-cdn-tencent',
      label: '豆瓣 CDN By CMLiussss（腾讯云）',
    },
    { value: 'cmliussss-cdn-ali', label: '豆瓣 CDN By CMLiussss（阿里云）' },
    { value: 'custom', label: '自定义代理' },
  ];

  // 豆瓣图片代理选项
  const doubanImageProxyTypeOptions = [
    { value: 'auto', label: '智能自动（推荐）' },
    { value: 'direct', label: '直连（浏览器直接请求豆瓣）' },
    { value: 'server', label: '服务器代理（由服务器代理请求豆瓣）' },
    { value: 'img3', label: '豆瓣官方精品 CDN（阿里云）' },
    {
      value: 'cmliussss-cdn-tencent',
      label: '豆瓣 CDN By CMLiussss（腾讯云）',
    },
    { value: 'cmliussss-cdn-ali', label: '豆瓣 CDN By CMLiussss（阿里云）' },
    { value: 'custom', label: '自定义代理' },
  ];

  // 获取感谢信息
  const getThanksInfo = (dataSource: string) => {
    switch (dataSource) {
      case 'cors-proxy-zwei':
        return {
          text: 'Thanks to @Zwei',
          url: 'https://github.com/bestzwei',
        };
      case 'cmliussss-cdn-tencent':
      case 'cmliussss-cdn-ali':
        return {
          text: 'Thanks to @CMLiussss',
          url: 'https://github.com/cmliu',
        };
      default:
        return null;
    }
  };

  useEffect(() => {
    if (config?.SiteConfig) {
      setSiteSettings({
        ...config.SiteConfig,
        DoubanProxyType: config.SiteConfig.DoubanProxyType || 'auto',
        DoubanProxy: config.SiteConfig.DoubanProxy || '',
        DoubanImageProxyType: config.SiteConfig.DoubanImageProxyType || 'auto',
        DoubanImageProxy: config.SiteConfig.DoubanImageProxy || '',
        TmdbApiKey: config.TMDBConfig?.ApiKey || '',
        TmdbProxyType: config.SiteConfig.TmdbProxyType || 'direct',
        TmdbProxy: config.SiteConfig.TmdbProxy || '',
        TmdbReverseProxy: config.SiteConfig.TmdbReverseProxy || '',
        DisableYellowFilter: config.SiteConfig.DisableYellowFilter || false,
        PreferredMinHeight: config.SiteConfig.PreferredMinHeight ?? 720,
        FluidSearch: config.SiteConfig.FluidSearch ?? true,
        SearchResultLoadMode:
          config.SiteConfig.SearchResultLoadMode === 'pagination'
            ? 'pagination'
            : 'infinite',
        LoginBackground:
          config.SiteConfig.LoginBackground ||
          'https://pan.yyds.nyc.mn/background.png',
      });
    }
    if (config?.AdFilterConfig) {
      setAdFilterEnabled(config.AdFilterConfig.enabled ?? true);
    }
  }, [config]);

  // 切换广告过滤总开关，立即调用 /api/admin/adfilter 保存
  const handleToggleAdFilterGlobal = async () => {
    if (adFilterSaving) return;
    const next = !adFilterEnabled;
    setAdFilterEnabled(next); // 乐观更新
    setAdFilterSaving(true);
    try {
      const resp = await fetch('/api/admin/adfilter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      });
      if (!resp.ok) {
        setAdFilterEnabled(!next); // 失败回滚
        const err = await resp.json().catch(() => null);
        showError(err?.error || '保存广告过滤开关失败');
      }
    } catch (e) {
      setAdFilterEnabled(!next);
      showError(e instanceof Error ? e.message : '保存广告过滤开关失败');
    } finally {
      setAdFilterSaving(false);
    }
  };

  // 点击外部区域关闭下拉框
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (isDoubanDropdownOpen) {
        const target = event.target as Element;
        if (!target.closest('[data-dropdown="douban-datasource"]')) {
          setIsDoubanDropdownOpen(false);
        }
      }
    };

    if (isDoubanDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      return () =>
        document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [isDoubanDropdownOpen]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (isDoubanImageProxyDropdownOpen) {
        const target = event.target as Element;
        if (!target.closest('[data-dropdown="douban-image-proxy"]')) {
          setIsDoubanImageProxyDropdownOpen(false);
        }
      }
    };

    if (isDoubanImageProxyDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      return () =>
        document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [isDoubanImageProxyDropdownOpen]);

  // 处理豆瓣数据源变化
  const handleDoubanDataSourceChange = (value: string) => {
    setSiteSettings((prev) => ({
      ...prev,
      DoubanProxyType: value,
    }));
  };

  // 处理豆瓣图片代理变化
  const handleDoubanImageProxyChange = (value: string) => {
    setSiteSettings((prev) => ({
      ...prev,
      DoubanImageProxyType: value,
    }));
  };

  const handleTestDoubanProxy = async (target: 'data' | 'image') => {
    const params = new URLSearchParams({
      target,
      proxyType:
        target === 'data'
          ? siteSettings.DoubanProxyType
          : siteSettings.DoubanImageProxyType,
      proxyUrl:
        target === 'data'
          ? siteSettings.DoubanProxy
          : siteSettings.DoubanImageProxy,
    });
    const loadingKey = target === 'data' ? 'testDoubanData' : 'testDoubanImage';

    await withLoading(loadingKey, async () => {
      const resp = await fetch(`/api/douban/health?${params.toString()}`, {
        cache: 'no-store',
      });
      const result = await resp.json().catch(() => ({}));
      const attempts = Array.isArray(result.attempts) ? result.attempts : [];
      const firstFailure = attempts.find((item: any) => !item.ok);
      const message = result.ok
        ? `成功：${result.provider}，${Math.round(result.durationMs || 0)}ms`
        : `失败：${firstFailure?.reason || result.error || '未知错误'}`;

      if (target === 'data') {
        setDoubanDataTestResult(message);
      } else {
        setDoubanImageTestResult(message);
      }

      if (!resp.ok || !result.ok) {
        throw new Error(message);
      }

      showSuccess(message, showAlert);
    }).catch((err) => {
      showError(
        err instanceof Error ? err.message : '豆瓣代理检测失败',
        showAlert,
      );
    });
  };

  // 保存站点配置
  const handleSave = async () => {
    await withLoading('saveSiteConfig', async () => {
      try {
        const resp = await fetch('/api/admin/site', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...siteSettings }),
        });

        if (!resp.ok) {
          const data = await resp.json().catch(() => ({}));
          throw new Error(data.error || `保存失败: ${resp.status}`);
        }

        showSuccess('保存成功, 请刷新页面', showAlert);
        window.dispatchEvent(new CustomEvent('doubanProxyChanged'));
        await refreshConfig();
      } catch (err) {
        showError(err instanceof Error ? err.message : '保存失败', showAlert);
        throw err;
      }
    });
  };

  if (!config) {
    return (
      <div className='text-center text-[var(--ink-secondary)]'>加载中...</div>
    );
  }

  return (
    <div className='space-y-6'>
      {/* 站点名称 */}
      <div>
        <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
          站点名称
        </label>
        <input
          type='text'
          value={siteSettings.SiteName}
          onChange={(e) =>
            setSiteSettings((prev) => ({ ...prev, SiteName: e.target.value }))
          }
          className='w-full px-3 py-2 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
        />
      </div>

      {/* 站点公告 */}
      <div>
        <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
          站点公告
        </label>
        <textarea
          value={siteSettings.Announcement}
          onChange={(e) =>
            setSiteSettings((prev) => ({
              ...prev,
              Announcement: e.target.value,
            }))
          }
          rows={3}
          className='w-full px-3 py-2 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
        />
      </div>

      {/* 豆瓣数据源设置 */}
      <div className='space-y-3'>
        <div>
          <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
            豆瓣数据代理
          </label>
          <div className='relative' data-dropdown='douban-datasource'>
            {/* 自定义下拉选择框 */}
            <button
              type='button'
              onClick={() => setIsDoubanDropdownOpen(!isDoubanDropdownOpen)}
              className='w-full px-3 py-2.5 pr-10 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg text-sm transition-colors bg-[var(--bg-canvas)] text-[var(--ink-primary)] text-left'
            >
              {
                doubanDataSourceOptions.find(
                  (option) => option.value === siteSettings.DoubanProxyType,
                )?.label
              }
            </button>

            {/* 下拉箭头 */}
            <div className='absolute inset-y-0 right-0 flex items-center pr-3 pointer-events-none'>
              <ChevronDown
                className={`w-4 h-4 text-[var(--ink-secondary)] transition-transform duration-200 ${
                  isDoubanDropdownOpen ? 'rotate-180' : ''
                }`}
              />
            </div>

            {/* 下拉选项列表 */}
            {isDoubanDropdownOpen && (
              <div className='absolute z-50 w-full mt-1 bg-[var(--bg-elevated)] backdrop-blur-xl border border-[var(--border-strong)] rounded-xl shadow-[0_16px_40px_rgba(0,0,0,0.5)] max-h-60 overflow-auto'>
                {doubanDataSourceOptions.map((option) => (
                  <button
                    key={option.value}
                    type='button'
                    onClick={() => {
                      handleDoubanDataSourceChange(option.value);
                      setIsDoubanDropdownOpen(false);
                    }}
                    className={`w-full px-3 py-2.5 text-left text-sm transition-colors duration-150 flex items-center justify-between hover:bg-white/[0.08] ${
                      siteSettings.DoubanProxyType === option.value
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--ink-primary)]'
                    }`}
                  >
                    <span className='truncate'>{option.label}</span>
                    {siteSettings.DoubanProxyType === option.value && (
                      <Check className='w-4 h-4 text-[var(--accent)] shrink-0 ml-2' />
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
          <p className='mt-1 text-xs text-[var(--ink-secondary)]'>
            选择获取豆瓣数据的方式
          </p>
          <div className='mt-2 flex items-center gap-2'>
            <button
              type='button'
              onClick={() => handleTestDoubanProxy('data')}
              disabled={isLoading('testDoubanData')}
              className={`inline-flex items-center text-xs disabled:opacity-60 ${buttonStyles.primary}`}
            >
              {isLoading('testDoubanData') ? '检测中...' : '检测数据代理'}
            </button>
            {doubanDataTestResult && (
              <span className='text-xs text-[var(--ink-secondary)]'>
                {doubanDataTestResult}
              </span>
            )}
          </div>

          {/* 感谢信息 */}
          {getThanksInfo(siteSettings.DoubanProxyType) && (
            <div className='mt-3'>
              <button
                type='button'
                onClick={() =>
                  window.open(
                    getThanksInfo(siteSettings.DoubanProxyType)!.url,
                    '_blank',
                  )
                }
                className='flex items-center justify-center gap-1.5 w-full px-3 text-xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer transition-colors'
              >
                <span className='font-medium'>
                  {getThanksInfo(siteSettings.DoubanProxyType)!.text}
                </span>
                <ExternalLink className='w-3.5 opacity-70' />
              </button>
            </div>
          )}
        </div>

        {/* 豆瓣代理地址设置 - 仅在选择自定义代理时显示 */}
        {siteSettings.DoubanProxyType === 'custom' && (
          <div>
            <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
              豆瓣代理地址
            </label>
            <input
              type='text'
              placeholder='例如: https://proxy.example.com/fetch?url='
              value={siteSettings.DoubanProxy}
              onChange={(e) =>
                setSiteSettings((prev) => ({
                  ...prev,
                  DoubanProxy: e.target.value,
                }))
              }
              className='w-full px-3 py-2.5 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg text-sm transition-colors bg-[var(--bg-canvas)] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]'
            />
            <p className='mt-1 text-xs text-[var(--ink-secondary)]'>
              自定义代理服务器地址
            </p>
          </div>
        )}
      </div>

      {/* 豆瓣图片代理设置 */}
      <div className='space-y-3'>
        <div>
          <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
            豆瓣图片代理
          </label>
          <div className='relative' data-dropdown='douban-image-proxy'>
            {/* 自定义下拉选择框 */}
            <button
              type='button'
              onClick={() =>
                setIsDoubanImageProxyDropdownOpen(
                  !isDoubanImageProxyDropdownOpen,
                )
              }
              className='w-full px-3 py-2.5 pr-10 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg text-sm transition-colors bg-[var(--bg-canvas)] text-[var(--ink-primary)] text-left'
            >
              {
                doubanImageProxyTypeOptions.find(
                  (option) =>
                    option.value === siteSettings.DoubanImageProxyType,
                )?.label
              }
            </button>

            {/* 下拉箭头 */}
            <div className='absolute inset-y-0 right-0 flex items-center pr-3 pointer-events-none'>
              <ChevronDown
                className={`w-4 h-4 text-[var(--ink-secondary)] transition-transform duration-200 ${
                  isDoubanImageProxyDropdownOpen ? 'rotate-180' : ''
                }`}
              />
            </div>

            {/* 下拉选项列表 */}
            {isDoubanImageProxyDropdownOpen && (
              <div className='absolute z-50 w-full mt-1 bg-[var(--bg-elevated)] backdrop-blur-xl border border-[var(--border-strong)] rounded-xl shadow-[0_16px_40px_rgba(0,0,0,0.5)] max-h-60 overflow-auto'>
                {doubanImageProxyTypeOptions.map((option) => (
                  <button
                    key={option.value}
                    type='button'
                    onClick={() => {
                      handleDoubanImageProxyChange(option.value);
                      setIsDoubanImageProxyDropdownOpen(false);
                    }}
                    className={`w-full px-3 py-2.5 text-left text-sm transition-colors duration-150 flex items-center justify-between hover:bg-white/[0.08] ${
                      siteSettings.DoubanImageProxyType === option.value
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--ink-primary)]'
                    }`}
                  >
                    <span className='truncate'>{option.label}</span>
                    {siteSettings.DoubanImageProxyType === option.value && (
                      <Check className='w-4 h-4 text-[var(--accent)] shrink-0 ml-2' />
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
          <p className='mt-1 text-xs text-[var(--ink-secondary)]'>
            选择获取豆瓣图片的方式
          </p>
          <div className='mt-2 flex items-center gap-2'>
            <button
              type='button'
              onClick={() => handleTestDoubanProxy('image')}
              disabled={isLoading('testDoubanImage')}
              className={`inline-flex items-center text-xs disabled:opacity-60 ${buttonStyles.primary}`}
            >
              {isLoading('testDoubanImage') ? '检测中...' : '检测图片代理'}
            </button>
            {doubanImageTestResult && (
              <span className='text-xs text-[var(--ink-secondary)]'>
                {doubanImageTestResult}
              </span>
            )}
          </div>

          {/* 感谢信息 */}
          {getThanksInfo(siteSettings.DoubanImageProxyType) && (
            <div className='mt-3'>
              <button
                type='button'
                onClick={() =>
                  window.open(
                    getThanksInfo(siteSettings.DoubanImageProxyType)!.url,
                    '_blank',
                  )
                }
                className='flex items-center justify-center gap-1.5 w-full px-3 text-xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer transition-colors'
              >
                <span className='font-medium'>
                  {getThanksInfo(siteSettings.DoubanImageProxyType)!.text}
                </span>
                <ExternalLink className='w-3.5 opacity-70' />
              </button>
            </div>
          )}
        </div>

        {/* 豆瓣代理地址设置 - 仅在选择自定义代理时显示 */}
        {siteSettings.DoubanImageProxyType === 'custom' && (
          <div>
            <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
              豆瓣图片代理地址
            </label>
            <input
              type='text'
              placeholder='例如: https://proxy.example.com/fetch?url='
              value={siteSettings.DoubanImageProxy}
              onChange={(e) =>
                setSiteSettings((prev) => ({
                  ...prev,
                  DoubanImageProxy: e.target.value,
                }))
              }
              className='w-full px-3 py-2.5 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg text-sm transition-colors bg-[var(--bg-canvas)] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]'
            />
            <p className='mt-1 text-xs text-[var(--ink-secondary)]'>
              自定义图片代理服务器地址
            </p>
          </div>
        )}
      </div>

      {/* TMDB 代理设置 */}
      <div className='space-y-3 p-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]'>
        <div>
          <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
            TMDB API Key
          </label>
          <input
            type='password'
            placeholder='输入 TMDB v3 API Key'
            value={siteSettings.TmdbApiKey}
            onChange={(e) =>
              setSiteSettings((prev) => ({
                ...prev,
                TmdbApiKey: e.target.value,
              }))
            }
            className='w-full px-3 py-2.5 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg text-sm bg-[var(--bg-canvas)] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]'
          />
        </div>

        <div>
          <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
            TMDB 代理模式
          </label>
          <select
            value={siteSettings.TmdbProxyType}
            onChange={(e) =>
              setSiteSettings((prev) => ({
                ...prev,
                TmdbProxyType: e.target.value as
                  | 'direct'
                  | 'forward'
                  | 'reverse',
              }))
            }
            className='w-full px-3 py-2.5 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg text-sm bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
          >
            <option value='direct'>直连</option>
            <option value='forward'>正向代理</option>
            <option value='reverse'>反向代理</option>
          </select>
        </div>

        {siteSettings.TmdbProxyType === 'forward' && (
          <div>
            <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
              TMDB 正向代理地址
            </label>
            <input
              type='text'
              placeholder='例如: https://proxy.example.com/fetch?url='
              value={siteSettings.TmdbProxy}
              onChange={(e) =>
                setSiteSettings((prev) => ({
                  ...prev,
                  TmdbProxy: e.target.value,
                }))
              }
              className='w-full px-3 py-2.5 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg text-sm bg-[var(--bg-canvas)] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]'
            />
          </div>
        )}

        {siteSettings.TmdbProxyType === 'reverse' && (
          <div>
            <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
              TMDB 反向代理地址
            </label>
            <input
              type='text'
              placeholder='例如: https://tmdb.your-domain.com'
              value={siteSettings.TmdbReverseProxy}
              onChange={(e) =>
                setSiteSettings((prev) => ({
                  ...prev,
                  TmdbReverseProxy: e.target.value,
                }))
              }
              className='w-full px-3 py-2.5 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg text-sm bg-[var(--bg-canvas)] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]'
            />
          </div>
        )}

        <button
          type='button'
          onClick={() =>
            withLoading('testTmdb', async () => {
              const resp = await fetch('/api/admin/tmdb/test', {
                cache: 'no-store',
              });
              const data = await resp.json().catch(() => ({}));
              if (!resp.ok) {
                throw new Error(data.error || 'TMDB 连通性测试失败');
              }
              showSuccess('TMDB 连通性测试通过', showAlert);
            }).catch((err) => {
              showError(
                err instanceof Error ? err.message : 'TMDB 连通性测试失败',
                showAlert,
              );
            })
          }
          disabled={isLoading('testTmdb')}
          className={`inline-flex items-center px-3 py-2 text-sm disabled:opacity-60 ${buttonStyles.primary}`}
        >
          {isLoading('testTmdb') ? '测试中...' : '测试 TMDB 连通性'}
        </button>
      </div>

      {/* 搜索接口可拉取最大页数 */}
      <div>
        <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
          搜索接口可拉取最大页数
        </label>
        <input
          type='number'
          min={1}
          value={siteSettings.SearchDownstreamMaxPage}
          onChange={(e) =>
            setSiteSettings((prev) => ({
              ...prev,
              SearchDownstreamMaxPage: Number(e.target.value),
            }))
          }
          className='w-full px-3 py-2 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
        />
      </div>

      {/* 站点接口缓存时间 */}
      <div>
        <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
          站点接口缓存时间（秒）
        </label>
        <input
          type='number'
          min={1}
          value={siteSettings.SiteInterfaceCacheTime}
          onChange={(e) =>
            setSiteSettings((prev) => ({
              ...prev,
              SiteInterfaceCacheTime: Number(e.target.value),
            }))
          }
          className='w-full px-3 py-2 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
        />
      </div>

      {/* 成人内容过滤 */}
      <div>
        <div className='flex items-center justify-between'>
          <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
            启用成人内容过滤
          </label>
          <button
            type='button'
            role='switch'
            aria-checked={!siteSettings.DisableYellowFilter}
            aria-label='启用成人内容过滤'
            onClick={() =>
              setSiteSettings((prev) => ({
                ...prev,
                DisableYellowFilter: !prev.DisableYellowFilter,
              }))
            }
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
              !siteSettings.DisableYellowFilter
                ? buttonStyles.toggleOn
                : buttonStyles.toggleOff
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full ${
                buttonStyles.toggleThumb
              } transition-transform ${
                !siteSettings.DisableYellowFilter
                  ? buttonStyles.toggleThumbOn
                  : buttonStyles.toggleThumbOff
              }`}
            />
          </button>
        </div>
        <p className='mt-1 text-xs text-[var(--ink-secondary)]'>
          开启后将过滤标记为成人资源的视频源和包含敏感关键词的内容。关闭后显示所有内容。
        </p>
      </div>

      <div>
        <label className='flex items-center justify-between gap-3 text-sm font-medium text-[var(--ink-primary)]'>
          最低优选画质
          <select
            className='rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2'
            value={siteSettings.PreferredMinHeight ?? 720}
            onChange={(event) => {
              const height = Number(event.target.value);
              setSiteSettings((prev) => ({
                ...prev,
                PreferredMinHeight: height === 1080 ? 1080 : 720,
              }));
            }}
          >
            <option value={720}>720p</option>
            <option value={1080}>1080p</option>
          </select>
        </label>
        <p className='mt-1 text-xs text-[var(--ink-secondary)]'>
          搜索和播放时优先选择达到此画质的源。没有合适的高清源时，仍可使用低画质源。
        </p>
      </div>

      {/* 流式搜索 */}
      <div>
        <div className='flex items-center justify-between'>
          <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
            启用流式搜索
          </label>
          <button
            type='button'
            role='switch'
            aria-checked={siteSettings.FluidSearch}
            aria-label='启用流式搜索'
            onClick={() =>
              setSiteSettings((prev) => ({
                ...prev,
                FluidSearch: !prev.FluidSearch,
              }))
            }
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
              siteSettings.FluidSearch
                ? buttonStyles.toggleOn
                : buttonStyles.toggleOff
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full ${
                buttonStyles.toggleThumb
              } transition-transform ${
                siteSettings.FluidSearch
                  ? buttonStyles.toggleThumbOn
                  : buttonStyles.toggleThumbOff
              }`}
            />
          </button>
        </div>
        <p className='mt-1 text-xs text-[var(--ink-secondary)]'>
          启用后搜索结果将实时流式返回，提升用户体验。
        </p>
      </div>

      {/* 搜索结果加载方式 */}
      <div>
        <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
          搜索结果加载方式
        </label>
        <div className='inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1'>
          {[
            { value: 'infinite' as const, label: '触底加载' },
            { value: 'pagination' as const, label: '分页显示' },
          ].map((option) => (
            <button
              key={option.value}
              type='button'
              onClick={() =>
                setSiteSettings((prev) => ({
                  ...prev,
                  SearchResultLoadMode: option.value,
                }))
              }
              className={`rounded-md px-3 py-1.5 text-sm transition-colors ${
                siteSettings.SearchResultLoadMode === option.value
                  ? 'bg-[var(--action)] text-[var(--action-ink)] font-medium'
                  : 'text-[var(--ink-secondary)] hover:bg-white/[0.06] hover:text-[var(--ink-primary)]'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className='mt-1 text-xs text-[var(--ink-secondary)]'>
          触底加载会随着下滑继续追加结果；分页显示则通过上一页/下一页切换。
        </p>
      </div>

      {/* 广告过滤总开关（独立于其他 SiteConfig，立即保存） */}
      <div>
        <div className='flex items-center justify-between'>
          <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
            启用 m3u8 广告过滤
          </label>
          <button
            type='button'
            role='switch'
            aria-checked={adFilterEnabled}
            aria-label='启用 m3u8 广告过滤'
            onClick={handleToggleAdFilterGlobal}
            disabled={adFilterSaving}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
              adFilterEnabled ? buttonStyles.toggleOn : buttonStyles.toggleOff
            } ${adFilterSaving ? 'opacity-50 cursor-not-allowed' : ''}`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full ${
                buttonStyles.toggleThumb
              } transition-transform ${
                adFilterEnabled
                  ? buttonStyles.toggleThumbOn
                  : buttonStyles.toggleThumbOff
              }`}
            />
          </button>
        </div>
        <p className='mt-1 text-xs text-[var(--ink-secondary)]'>
          自动识别并删除 CMS 资源站 m3u8 中由 #EXT-X-DISCONTINUITY
          拼接的广告分段。
          关掉后所有源直连上游，不再走过滤代理。可在视频源列表里对单个源单独豁免。
        </p>
      </div>

      {/* 登录页面背景图设置 */}
      <div className='space-y-4 p-4 bg-[var(--bg-elevated)] rounded-xl border border-[var(--border-subtle)]'>
        <div className='flex items-center gap-2'>
          <h4 className='text-sm font-medium text-[var(--ink-primary)]'>
            登录页面背景设置
          </h4>
        </div>
        <p className='text-xs text-[var(--ink-secondary)] -mt-2'>
          设置登录页面的背景图片。支持本地图片路径（如
          /background.png）或外部图片直链。留空则使用默认动态背景。
        </p>
        <div>
          <label className='block text-sm font-medium text-[var(--ink-primary)] mb-1'>
            背景图片地址
          </label>
          <input
            type='text'
            placeholder='例如: /background.png 或 https://example.com/bg.jpg'
            value={siteSettings.LoginBackground}
            onChange={(e) =>
              setSiteSettings((prev) => ({
                ...prev,
                LoginBackground: e.target.value,
              }))
            }
            className='w-full px-3 py-2 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg text-sm transition-colors bg-[var(--bg-canvas)] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]'
          />
        </div>
        {/* 背景图预览 */}
        {siteSettings.LoginBackground && (
          <div className='mt-3'>
            <label className='block text-sm font-medium text-[var(--ink-primary)] mb-2'>
              背景预览
            </label>
            <div className='relative w-full h-32 rounded-lg overflow-hidden border border-[var(--border-subtle)]'>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={siteSettings.LoginBackground}
                alt='背景预览'
                className='w-full h-full object-cover'
                onError={(e) => {
                  (e.target as HTMLImageElement).style.display = 'none';
                }}
              />
              <div className='absolute inset-0 bg-black/30 flex items-center justify-center'>
                <span className='text-white text-sm font-medium px-3 py-1 bg-black/50 rounded-lg'>
                  登录背景预览
                </span>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 操作按钮 */}
      <div className='flex justify-end'>
        <button
          type='button'
          onClick={handleSave}
          disabled={isLoading('saveSiteConfig')}
          className={`px-4 py-2 ${
            isLoading('saveSiteConfig')
              ? buttonStyles.disabled
              : buttonStyles.success
          } rounded-lg transition-colors`}
        >
          {isLoading('saveSiteConfig') ? '保存中…' : '保存'}
        </button>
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
    </div>
  );
};

export { SiteConfigComponent };
export default SiteConfigComponent;
