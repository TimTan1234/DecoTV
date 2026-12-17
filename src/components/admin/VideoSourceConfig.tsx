/* eslint-disable @typescript-eslint/no-explicit-any, no-console */

'use client';

import {
  closestCenter,
  DndContext,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  restrictToParentElement,
  restrictToVerticalAxis,
} from '@dnd-kit/modifiers';
import {
  arrayMove,
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Database,
  Download,
  GripVertical,
  Upload,
} from 'lucide-react';
import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';

import {
  AdminConfig,
  PoolCandidate,
  SourceHeartbeatConfig,
  SourcePoolConfig,
} from '@/lib/admin.types';
import {
  cloneDefaultPresetVideoSources,
  isHeartbeatDue,
  normalizeSourceHeartbeatConfig,
  normalizeSourcePoolConfig,
  rankSourcesByQuality,
} from '@/lib/source-heartbeat';
import { activeSourceOwners } from '@/lib/source-pool-model';
import { recentEvidence } from '@/lib/source-pool-policy';
import { tvboxAdmissionCurrent } from '@/lib/tvbox/playback-evidence';

import type { ImportExportModalProps } from '@/components/ImportExportModal';

import { AlertModal, showError, useAlertModal } from './AlertModal';
import LegadoSources from './LegadoSources';
import PlaybackActivity from './PlaybackActivity';
import SourcePoolDetails from './SourcePoolDetails';
import { buttonStyles } from './styles';
import TvboxBridge from './TvboxBridge';
import TvboxSubscriptions from './TvboxSubscriptions';
import TvboxTrial from './TvboxTrial';
import type { DataSource } from './types';
import { useLoadingState } from './useLoadingState';

const ImportExportModal = dynamic<ImportExportModalProps>(
  () => import('../ImportExportModal').then((mod) => mod.default),
  { ssr: false },
);

// 视频源配置组件
const VideoSourceConfig = ({
  config,
  refreshConfig,
  storageMode,
  isOwner,
  updateConfig,
}: {
  config: AdminConfig | null;
  refreshConfig: () => Promise<void>;
  storageMode: 'cloud' | 'local';
  isOwner: boolean;
  updateConfig: (
    updater: (prev: AdminConfig | null) => AdminConfig | null,
  ) => void;
}) => {
  const { alertModal, showAlert, hideAlert } = useAlertModal();
  const { isLoading, withLoading } = useLoadingState();
  const [sources, setSources] = useState<DataSource[]>([]);
  const [showAddForm, setShowAddForm] = useState(false);
  const [orderChanged, setOrderChanged] = useState(false);
  const [newSource, setNewSource] = useState<DataSource>({
    name: '',
    key: '',
    api: '',
    detail: '',
    disabled: false,
    from: 'config',
  });

  // 批量操作相关状态
  const [selectedSources, setSelectedSources] = useState<Set<string>>(
    new Set(),
  );

  // 使用 useMemo 计算全选状态，避免每次渲染都重新计算
  const selectAll = useMemo(() => {
    return selectedSources.size === sources.length && selectedSources.size > 0;
  }, [selectedSources.size, sources.length]);

  // 确认弹窗状态
  const [confirmModal, setConfirmModal] = useState<{
    isOpen: boolean;
    title: string;
    message: string;
    onConfirm: () => void;
    onCancel: () => void;
  }>({
    isOpen: false,
    title: '',
    message: '',
    onConfirm: () => {},
    onCancel: () => {},
  });

  // 有效性检测相关状态
  const [showValidationModal, setShowValidationModal] = useState(false);

  // Escape 键关闭弹窗
  useEffect(() => {
    if (!showValidationModal && !confirmModal.isOpen) return;
    const handleKeyDown = (e: { key: string }) => {
      if (e.key !== 'Escape') return;
      if (confirmModal.isOpen) {
        confirmModal.onCancel();
      } else if (showValidationModal) {
        setShowValidationModal(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showValidationModal, confirmModal]);
  const [searchKeyword, setSearchKeyword] = useState('');
  const [isValidating, setIsValidating] = useState(false);
  const [validationResults, setValidationResults] = useState<
    Array<{
      key: string;
      name: string;
      status: 'valid' | 'no_results' | 'invalid' | 'validating';
      message: string;
      resultCount: number;
    }>
  >([]);

  // 导入导出相关状态
  const [importExportModal, setImportExportModal] = useState<{
    isOpen: boolean;
    mode: 'import' | 'export' | 'result';
    result?: {
      success: number;
      failed: number;
      skipped: number;
      details: Array<{
        name: string;
        key: string;
        status: 'success' | 'failed' | 'skipped';
        reason?: string;
      }>;
    };
  }>({
    isOpen: false,
    mode: 'import',
  });

  // dnd-kit 传感器
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 5, // 轻微位移即可触发
      },
    }),
    useSensor(TouchSensor, {
      activationConstraint: {
        delay: 150, // 长按 150ms 后触发，避免与滚动冲突
        tolerance: 5,
      },
    }),
  );

  // 心跳检测配置与状态
  const [heartbeatConfig, setHeartbeatConfig] = useState<SourceHeartbeatConfig>(
    () => normalizeSourceHeartbeatConfig(config?.SourceHeartbeatConfig),
  );
  const [isRunningHeartbeat, setIsRunningHeartbeat] = useState(false);

  // 候选源池配置与状态
  const [poolConfig, setPoolConfig] = useState<SourcePoolConfig>(() =>
    normalizeSourcePoolConfig(config?.SourcePoolConfig),
  );
  const [poolPanelOpen, setPoolPanelOpen] = useState(false);
  const [isRunningPool, setIsRunningPool] = useState(false);
  const [newSubscription, setNewSubscription] = useState({ name: '', url: '' });
  const poolCandidates = useMemo(
    () => rankSourcesByQuality<PoolCandidate>(config?.SourcePool || []),
    [config?.SourcePool],
  );

  // 初始化
  useEffect(() => {
    if (config?.SourceConfig) {
      setSources(config.SourceConfig);
      // 进入时重置 orderChanged
      setOrderChanged(false);
      // 重置选择状态
      setSelectedSources(new Set());
    }
    if (config) {
      setHeartbeatConfig(
        normalizeSourceHeartbeatConfig(config.SourceHeartbeatConfig),
      );
      setPoolConfig(normalizeSourcePoolConfig(config.SourcePoolConfig));
    }
  }, [config]);

  // 本地模式下直接更新配置
  const updateSourceConfigLocally = (
    action: string,
    payload: Record<string, any>,
  ) => {
    updateConfig((prev) => {
      if (!prev) return prev;
      const sources = [...(prev.SourceConfig || [])];

      switch (action) {
        case 'add': {
          const newSource: DataSource = {
            key: payload.key,
            name: payload.name,
            api: payload.api,
            detail: payload.detail || '',
            disabled: false,
            is_adult: payload.is_adult || false,
            from: 'custom',
          };
          sources.push(newSource);
          break;
        }
        case 'delete': {
          const idx = sources.findIndex((s) => s.key === payload.key);
          if (idx !== -1) sources.splice(idx, 1);
          break;
        }
        case 'enable': {
          const source = sources.find((s) => s.key === payload.key);
          if (source) {
            source.disabled = false;
            source.disabledByHeartbeat = false;
          }
          break;
        }
        case 'disable': {
          const source = sources.find((s) => s.key === payload.key);
          if (source) {
            source.disabled = true;
            source.disabledByHeartbeat = false;
          }
          break;
        }
        case 'update_adult': {
          const source = sources.find((s) => s.key === payload.key);
          if (source) source.is_adult = payload.is_adult;
          break;
        }
        case 'sort': {
          if (payload.order && Array.isArray(payload.order)) {
            const orderMap = new Map(
              payload.order.map((key: string, idx: number) => [key, idx]),
            );
            sources.sort((a, b) => {
              const aIdx = orderMap.get(a.key) ?? 999;
              const bIdx = orderMap.get(b.key) ?? 999;
              return aIdx - bIdx;
            });
          }
          break;
        }
        case 'batch_enable': {
          payload.keys?.forEach((key: string) => {
            const source = sources.find((s) => s.key === key);
            if (source) {
              source.disabled = false;
              source.disabledByHeartbeat = false;
            }
          });
          break;
        }
        case 'batch_disable': {
          payload.keys?.forEach((key: string) => {
            const source = sources.find((s) => s.key === key);
            if (source) {
              source.disabled = true;
              source.disabledByHeartbeat = false;
            }
          });
          break;
        }
        case 'batch_delete': {
          payload.keys?.forEach((key: string) => {
            const idx = sources.findIndex((s) => s.key === key);
            if (idx !== -1) sources.splice(idx, 1);
          });
          break;
        }
        case 'import_presets': {
          const existingKeys = new Set(sources.map((s) => s.key));
          for (const preset of cloneDefaultPresetVideoSources()) {
            if (!existingKeys.has(preset.key)) {
              sources.push(preset);
              existingKeys.add(preset.key);
            }
          }
          break;
        }
      }

      return { ...prev, SourceConfig: sources };
    });
  };

  // 通用 API 请求
  const callSourceApi = async (body: Record<string, any>) => {
    // 本地模式：直接更新配置，不调用 API
    if (storageMode === 'local') {
      updateSourceConfigLocally(body.action, body);
      showAlert({
        type: 'success',
        title: '操作成功',
        message: '配置已保存到本地',
        timer: 2000,
      });
      return;
    }

    try {
      const resp = await fetch('/api/admin/source', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body }),
      });

      if (!resp.ok) {
        const data = await resp.json().catch(() => ({}));

        // 401 鉴权失败：保留表单，提示并引导重新登录
        if (resp.status === 401) {
          showError(
            data.error ||
              '登录已过期或未配置 AUTH_SECRET，请检查 Docker 环境变量后重新登录。',
            showAlert,
          );
          // 轻量跳转到登录页，避免多次点击无响应
          setTimeout(() => {
            window.location.href = '/login';
          }, 300);
          throw new Error('Unauthorized');
        }

        throw new Error(data.error || `操作失败: ${resp.status}`);
      }

      // 成功后刷新配置
      await refreshConfig();
    } catch (err) {
      showError(err instanceof Error ? err.message : '操作失败', showAlert);
      throw err; // 向上抛出方便调用处判断
    }
  };

  const handleToggleEnable = (key: string) => {
    const target = sources.find((s) => s.key === key);
    if (!target) return;
    const action = target.disabled ? 'enable' : 'disable';
    withLoading(`toggleSource_${key}`, () =>
      callSourceApi({ action, key }),
    ).catch(() => {
      console.error('操作失败', action, key);
    });
  };

  const handleToggleAdult = (key: string) => {
    const target = sources.find((s) => s.key === key);
    if (!target) return;
    const newAdultStatus = !target.is_adult;

    withLoading(`toggleAdult_${key}`, () =>
      callSourceApi({
        action: 'update_adult',
        key,
        is_adult: newAdultStatus,
      }),
    ).catch(() => {
      console.error('切换成人标记失败', key);
    });
  };

  // 切换该源是否走 m3u8 广告过滤代理（disable_ad_filter=true 时该源直连上游，跳过过滤）
  const handleToggleAdFilter = (key: string) => {
    const target = sources.find((s) => s.key === key);
    if (!target) return;
    const newDisable = !target.disable_ad_filter;

    withLoading(`toggleAdFilter_${key}`, () =>
      callSourceApi({
        action: 'update_ad_filter',
        key,
        disable_ad_filter: newDisable,
      }),
    ).catch(() => {
      console.error('切换广告过滤豁免失败', key);
    });
  };

  const handleDelete = (key: string) => {
    const target = sources.find((s) => s.key === key);
    if (!target) return;

    // 检查是否是系统预设源
    if (target.from === 'config') {
      showAlert({
        type: 'warning',
        title: '无法删除系统预设源',
        message:
          `❌ "${target.name}" 是系统预设源（from=config），无法直接删除。\n\n` +
          `💡 此源来自「配置文件」标签页中的 JSON 配置。\n\n` +
          `如需删除，请：\n` +
          `1. 前往「配置文件」标签页\n` +
          `2. 修改或清空配置文件内容\n` +
          `3. 保存后即可删除对应的系统预设源\n\n` +
          `⚠️ 只有手动添加的自定义源可以直接删除。`,
      });
      return;
    }

    withLoading(`deleteSource_${key}`, () =>
      callSourceApi({ action: 'delete', key }),
    ).catch(() => {
      console.error('操作失败', 'delete', key);
    });
  };

  const handleAddSource = () => {
    if (!newSource.name || !newSource.key || !newSource.api) return;
    withLoading('addSource', async () => {
      await callSourceApi({
        action: 'add',
        key: newSource.key,
        name: newSource.name,
        api: newSource.api,
        detail: newSource.detail,
        is_adult: newSource.is_adult || false,
      });
      setNewSource({
        name: '',
        key: '',
        api: '',
        detail: '',
        disabled: false,
        is_adult: false,
        from: 'custom',
      });
      setShowAddForm(false);
    }).catch(() => {
      console.error('操作失败', 'add', newSource);
    });
  };

  const handleDragEnd = (event: any) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = sources.findIndex((s) => s.key === active.id);
    const newIndex = sources.findIndex((s) => s.key === over.id);
    setSources((prev) => arrayMove(prev, oldIndex, newIndex));
    setOrderChanged(true);
  };

  const handleSaveOrder = () => {
    const order = sources.map((s) => s.key);
    withLoading('saveSourceOrder', () =>
      callSourceApi({ action: 'sort', order }),
    )
      .then(() => {
        setOrderChanged(false);
      })
      .catch(() => {
        console.error('操作失败', 'sort', order);
      });
  };

  // 批量标记/取消标记成人资源
  const handleBatchMarkAdult = async (markAsAdult: boolean) => {
    if (selectedSources.size === 0) {
      showAlert({
        type: 'warning',
        title: '请先选择要操作的视频源',
        message: '请选择至少一个视频源',
      });
      return;
    }

    const keys = Array.from(selectedSources);
    const loadingKey = markAsAdult
      ? 'batchSource_mark_adult'
      : 'batchSource_unmark_adult';

    try {
      await withLoading(loadingKey, async () => {
        // 逐个更新成人标记
        for (const key of keys) {
          await callSourceApi({
            action: 'update_adult',
            key,
            is_adult: markAsAdult,
          });
        }
      });

      showAlert({
        type: 'success',
        title: markAsAdult ? '批量标记成功' : '批量取消标记成功',
        message: `已${markAsAdult ? '标记' : '取消标记'} ${
          keys.length
        } 个视频源`,
        timer: 3000,
      });

      // 重置选择状态
      setSelectedSources(new Set());
    } catch (err) {
      showAlert({
        type: 'error',
        title: markAsAdult ? '批量标记失败' : '批量取消标记失败',
        message: err instanceof Error ? err.message : '操作失败',
      });
    }
  };

  // 有效性检测函数
  const handleValidateSources = async () => {
    if (!searchKeyword.trim()) {
      showAlert({
        type: 'warning',
        title: '请输入搜索关键词',
        message: '搜索关键词不能为空',
      });
      return;
    }

    await withLoading('validateSources', async () => {
      setIsValidating(true);
      setValidationResults([]); // 清空之前的结果
      setShowValidationModal(false); // 立即关闭弹窗

      // 初始化所有视频源为检测中状态
      const initialResults = sources.map((source) => ({
        key: source.key,
        name: source.name,
        status: 'validating' as const,
        message: '检测中...',
        resultCount: 0,
      }));
      setValidationResults(initialResults);

      try {
        // 使用EventSource接收流式数据
        const eventSource = new EventSource(
          `/api/admin/source/validate?q=${encodeURIComponent(
            searchKeyword.trim(),
          )}`,
        );

        eventSource.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);

            switch (data.type) {
              case 'start':
                console.log(`开始检测 ${data.totalSources} 个视频源`);
                break;

              case 'ping':
                break;

              case 'source_result':
              case 'source_error':
                // 更新验证结果
                setValidationResults((prev) => {
                  const existing = prev.find((r) => r.key === data.source);
                  const message =
                    data.message ||
                    (data.status === 'valid'
                      ? '搜索正常'
                      : data.status === 'no_results'
                        ? '无法搜索到结果'
                        : '连接失败');
                  const resultCount =
                    typeof data.resultCount === 'number'
                      ? data.resultCount
                      : data.status === 'valid'
                        ? 1
                        : 0;
                  if (existing) {
                    return prev.map((r) =>
                      r.key === data.source
                        ? {
                            key: data.source,
                            name:
                              sources.find((s) => s.key === data.source)
                                ?.name || data.source,
                            status: data.status,
                            message,
                            resultCount,
                          }
                        : r,
                    );
                  } else {
                    return [
                      ...prev,
                      {
                        key: data.source,
                        name:
                          sources.find((s) => s.key === data.source)?.name ||
                          data.source,
                        status: data.status,
                        message,
                        resultCount,
                      },
                    ];
                  }
                });
                break;

              case 'complete':
                console.log(
                  `检测完成，共检测 ${data.completedSources} 个视频源`,
                );
                eventSource.close();
                setIsValidating(false);
                break;
            }
          } catch (error) {
            console.error('解析EventSource数据失败:', error);
          }
        };

        eventSource.onerror = (error) => {
          console.error('EventSource错误:', error);
          eventSource.close();
          setIsValidating(false);
          showAlert({
            type: 'error',
            title: '验证失败',
            message: '连接错误，请重试',
          });
        };

        // 设置超时，防止长时间等待
        setTimeout(() => {
          if (eventSource.readyState === EventSource.OPEN) {
            eventSource.close();
            setIsValidating(false);
            showAlert({
              type: 'warning',
              title: '验证超时',
              message: '检测超时，请重试',
            });
          }
        }, 60000); // 60秒超时
      } catch (error) {
        setIsValidating(false);
        showAlert({
          type: 'error',
          title: '验证失败',
          message: error instanceof Error ? error.message : '未知错误',
        });
        throw error;
      }
    });
  };

  // 一键选中失效视频源（状态为 no_results 或 invalid）
  const handleSelectInvalidSources = useCallback(() => {
    const invalidKeys = validationResults
      .filter((r) => r.status === 'no_results' || r.status === 'invalid')
      .map((r) => r.key);

    if (invalidKeys.length === 0) {
      showAlert({
        type: 'warning',
        title: '没有失效的视频源',
        message: '当前没有检测到失效或无法搜索的视频源',
        timer: 3000,
      });
      return;
    }

    setSelectedSources(new Set(invalidKeys));
    showAlert({
      type: 'success',
      title: '已选中失效源',
      message: `已选中 ${invalidKeys.length} 个失效或无法搜索的视频源`,
      timer: 3000,
    });
  }, [validationResults, showAlert]);

  // 获取失效视频源数量
  const invalidSourceCount = useMemo(() => {
    return validationResults.filter(
      (r) => r.status === 'no_results' || r.status === 'invalid',
    ).length;
  }, [validationResults]);

  // 保存视频源心跳配置
  const handleSaveHeartbeatConfig = async () => {
    const normalized = normalizeSourceHeartbeatConfig(heartbeatConfig);
    try {
      await withLoading('saveHeartbeatConfig', async () => {
        if (storageMode === 'local') {
          updateConfig((prev) =>
            prev ? { ...prev, SourceHeartbeatConfig: normalized } : prev,
          );
          setHeartbeatConfig(normalized);
          return;
        }
        const resp = await fetch('/api/admin/source/heartbeat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'update_config',
            config: normalized,
          }),
        });
        const data = await resp.json();
        if (!resp.ok) {
          throw new Error(data.error || '保存心跳配置失败');
        }
        setHeartbeatConfig(
          normalizeSourceHeartbeatConfig(data.heartbeatConfig),
        );
        await refreshConfig();
      });
      showAlert({
        type: 'success',
        title: '心跳配置已保存',
        message: normalized.enabled
          ? `已启用自动心跳（间隔 ${normalized.intervalMinutes} 分钟，低源告警阈值 < ${normalized.minValidSources}）`
          : '已关闭自动心跳检测',
        timer: 2500,
      });
    } catch (err) {
      showAlert({
        type: 'error',
        title: '保存失败',
        message: err instanceof Error ? err.message : '保存心跳配置失败',
      });
    }
  };

  // 执行视频源心跳检测
  const handleRunHeartbeat = useCallback(
    async (options: { silent?: boolean } = {}) => {
      if (isRunningHeartbeat) return;
      setIsRunningHeartbeat(true);
      try {
        const resp = await fetch('/api/admin/source/heartbeat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'run',
            ...(storageMode === 'local' ? { sources, heartbeatConfig } : {}),
          }),
        });
        const data = await resp.json();
        if (!resp.ok) {
          throw new Error(data.error || '心跳检测失败');
        }

        if (storageMode === 'local') {
          updateConfig((prev) =>
            prev
              ? {
                  ...prev,
                  SourceConfig: data.sources || prev.SourceConfig,
                  SourceHeartbeatConfig:
                    data.heartbeatConfig || prev.SourceHeartbeatConfig,
                }
              : prev,
          );
        } else {
          await refreshConfig();
        }

        if (data.heartbeatConfig) {
          setHeartbeatConfig(
            normalizeSourceHeartbeatConfig(data.heartbeatConfig),
          );
        }

        const summary = data.summary;
        const threshold =
          data.heartbeatConfig?.minValidSources ??
          heartbeatConfig.minValidSources;
        if (data.lowSourceWarning) {
          showAlert({
            type: 'warning',
            title: '⚠️ 有效视频源数量偏低',
            message: `心跳检测完成：当前仅剩 ${data.activeValidCount} 个有效视频源（低于告警阈值 ${threshold} 个）。本次自动禁用 ${summary?.disabledKeys?.length || 0} 个、自动恢复 ${summary?.enabledKeys?.length || 0} 个，请及时补充或检查可用视频源。`,
          });
        } else if (!options.silent) {
          showAlert({
            type: 'success',
            title: '心跳检测完成',
            message: `已检测 ${summary?.checked || 0} 个源：有效 ${summary?.valid || 0}，失效 ${summary?.invalid || 0}，自动禁用 ${summary?.disabledKeys?.length || 0}，自动恢复 ${summary?.enabledKeys?.length || 0}，当前启用 ${data.activeValidCount} 个。`,
            timer: 4000,
          });
        }
      } catch (err) {
        if (!options.silent) {
          showAlert({
            type: 'error',
            title: '心跳检测失败',
            message: err instanceof Error ? err.message : '网络错误',
          });
        }
      } finally {
        setIsRunningHeartbeat(false);
      }
    },
    [
      heartbeatConfig,
      isRunningHeartbeat,
      refreshConfig,
      showAlert,
      sources,
      storageMode,
      updateConfig,
    ],
  );

  // 本地模式下的前端定时心跳触发
  useEffect(() => {
    if (storageMode !== 'local' || !heartbeatConfig.enabled) return;
    const timer = setInterval(() => {
      if (isHeartbeatDue(heartbeatConfig)) {
        void handleRunHeartbeat({ silent: true });
      }
    }, 60 * 1000);
    return () => clearInterval(timer);
  }, [storageMode, heartbeatConfig, handleRunHeartbeat]);

  // 候选源池 API（仅服务端存储模式可用）
  const callPoolApi = async (body: Record<string, unknown>) => {
    if (storageMode === 'local') {
      throw new Error('候选源池需要服务端存储');
    }
    const resp = await fetch('/api/admin/source/pool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || '候选源池操作失败');
    }
    await refreshConfig();
    return data;
  };

  const handlePoolAction = (
    loadingKey: string,
    body: Record<string, unknown>,
    failTitle: string,
  ) =>
    withLoading(loadingKey, () => callPoolApi(body)).catch((err) => {
      showAlert({
        type: 'error',
        title: failTitle,
        message: err instanceof Error ? err.message : '网络错误',
      });
    });

  const handleSavePoolConfig = async () => {
    const normalized = normalizeSourcePoolConfig(poolConfig);
    await handlePoolAction(
      'savePoolConfig',
      {
        action: 'update_config',
        config: {
          enabled: normalized.enabled,
          observationOnly: normalized.observationOnly,
          subscriptions: normalized.subscriptions.filter(
            (sub) => sub.format !== 'tvbox',
          ),
          targetActive: normalized.targetActive,
          syncIntervalHours: normalized.syncIntervalHours,
        },
      },
      '保存失败',
    );
  };

  const handleAddSubscription = () => {
    const url = newSubscription.url.trim();
    if (!/^https?:\/\//i.test(url)) {
      showAlert({
        type: 'error',
        title: '订阅地址无效',
        message: '请填写 http(s) 开头的订阅地址',
      });
      return;
    }
    setPoolConfig((prev) => ({
      ...prev,
      subscriptions: [
        ...prev.subscriptions,
        {
          name:
            newSubscription.name.trim() ||
            url.replace(/^https?:\/\//i, '').split('/')[0],
          url,
          enabled: true,
        },
      ],
    }));
    setNewSubscription({ name: '', url: '' });
  };

  const handleRunPool = async () => {
    if (isRunningPool) return;
    setIsRunningPool(true);
    try {
      const data = await callPoolApi({ action: 'run' });
      const summary = data.summary;
      showAlert({
        type: 'success',
        title: '候选源池运行完成',
        message: `同步新增 ${summary?.syncAdded || 0}、移除 ${summary?.syncRemoved || 0}；测活 ${summary?.probedValid || 0}/${summary?.probed || 0} 有效；补进 ${summary?.promoted?.length || 0} 个，换优 ${summary?.swapped?.length || 0} 个。${summary?.syncErrors?.length ? `\n订阅同步失败：${summary.syncErrors.join('；')}` : ''}`,
        timer: 5000,
      });
    } catch (err) {
      showAlert({
        type: 'error',
        title: '候选源池运行失败',
        message: err instanceof Error ? err.message : '网络错误',
      });
    } finally {
      setIsRunningPool(false);
    }
  };

  const handlePromoteCandidate = (key: string) =>
    handlePoolAction(
      `promoteCandidate_${key}`,
      { action: 'promote', key },
      '提为正式源失败',
    );

  const handleRemoveCandidate = (key: string) =>
    handlePoolAction(
      `removeCandidate_${key}`,
      { action: 'remove_candidate', key },
      '删除候选失败',
    );

  const handleTogglePin = (key: string) => {
    const target = sources.find((s) => s.key === key);
    if (!target) return;
    return handlePoolAction(
      `togglePin_${key}`,
      { action: 'pin', key, pinned: !target.pinned },
      '切换锁定失败',
    );
  };

  // 一键导入预设影视源（8 个苹果 CMS V10 源，去重追加）
  const handleImportPresetSources = async () => {
    try {
      await withLoading('importPresetSources', async () => {
        await callSourceApi({ action: 'import_presets' });
      });
      showAlert({
        type: 'success',
        title: '预设视频源已导入',
        message: '已合并内置 8 个常用苹果 CMS V10 影视源（已存在的源自动跳过）',
        timer: 3000,
      });
    } catch (err) {
      showAlert({
        type: 'error',
        title: '导入失败',
        message: err instanceof Error ? err.message : '导入预设视频源失败',
      });
    }
  };

  // 导出视频源
  const handleExportSources = (exportFormat: 'array' | 'config' = 'array') => {
    try {
      // 获取要导出的源（如果有选中则导出选中的，否则导出全部）
      const sourcesToExport =
        selectedSources.size > 0
          ? sources.filter((s) => selectedSources.has(s.key))
          : sources;

      if (sourcesToExport.length === 0) {
        showAlert({
          type: 'warning',
          title: '没有可导出的视频源',
          message: '请先添加视频源或选择要导出的视频源',
        });
        return;
      }

      let exportData: any;
      let filename: string;
      const now = new Date();
      const timestamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);

      if (exportFormat === 'config') {
        // 配置文件格式: { api_site: { key: { name, api, detail, is_adult } } }
        const apiSiteObj: Record<
          string,
          {
            name: string;
            api: string;
            detail?: string;
            is_adult?: boolean;
          }
        > = {};

        sourcesToExport.forEach((source) => {
          apiSiteObj[source.key] = {
            name: source.name,
            api: source.api,
          };
          if (source.detail) {
            apiSiteObj[source.key].detail = source.detail;
          }
          if (source.is_adult) {
            apiSiteObj[source.key].is_adult = source.is_adult;
          }
        });

        exportData = {
          api_site: apiSiteObj,
        };
        filename = `config_${timestamp}.json`;
      } else {
        // 数组格式（用于导入功能）
        exportData = sourcesToExport.map((source) => ({
          name: source.name,
          key: source.key,
          api: source.api,
          detail: source.detail || '',
          disabled: source.disabled || false,
          is_adult: source.is_adult || false,
        }));
        filename = `video_sources_${timestamp}.json`;
      }

      // 创建下载
      const blob = new Blob([JSON.stringify(exportData, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      const formatText =
        exportFormat === 'config' ? '配置文件格式' : '数组格式';
      showAlert({
        type: 'success',
        title: '导出成功',
        message: `已导出 ${sourcesToExport.length} 个视频源（${formatText}）到 ${filename}`,
        timer: 3000,
      });

      // 关闭模态框
      setImportExportModal({ isOpen: false, mode: 'export' });
    } catch (err) {
      showAlert({
        type: 'error',
        title: '导出失败',
        message: err instanceof Error ? err.message : '未知错误',
      });
    }
  };

  // 导入视频源
  const handleImportSources = async (
    file: File,
    onProgress?: (current: number, total: number) => void,
  ) => {
    try {
      const text = await file.text();
      const importData = JSON.parse(text);

      if (!Array.isArray(importData)) {
        throw new Error('JSON 格式错误：应为数组格式');
      }

      const result = {
        success: 0,
        failed: 0,
        skipped: 0,
        details: [] as Array<{
          name: string;
          key: string;
          status: 'success' | 'failed' | 'skipped';
          reason?: string;
        }>,
      };

      const total = importData.length;

      // 逐个导入，并更新进度
      for (let i = 0; i < importData.length; i++) {
        const item = importData[i];

        // 更新进度
        if (onProgress) {
          onProgress(i + 1, total);
        }
        try {
          // 验证必要字段
          if (!item.name || !item.key || !item.api) {
            result.failed++;
            result.details.push({
              name: item.name || '未知',
              key: item.key || '未知',
              status: 'failed',
              reason: '缺少必要字段（name、key 或 api）',
            });
            continue;
          }

          // 检查是否已存在
          const exists = sources.find((s) => s.key === item.key);
          if (exists) {
            result.skipped++;
            result.details.push({
              name: item.name,
              key: item.key,
              status: 'skipped',
              reason: '该 key 已存在，跳过导入',
            });
            continue;
          }

          // 导入
          await callSourceApi({
            action: 'add',
            key: item.key,
            name: item.name,
            api: item.api,
            detail: item.detail || '',
            is_adult: item.is_adult || false,
          });

          result.success++;
          result.details.push({
            name: item.name,
            key: item.key,
            status: 'success',
          });
        } catch (err) {
          result.failed++;
          result.details.push({
            name: item.name,
            key: item.key,
            status: 'failed',
            reason: err instanceof Error ? err.message : '导入失败',
          });
        }
      }

      // 显示结果
      setImportExportModal({
        isOpen: true,
        mode: 'result',
        result,
      });

      // 如果有成功导入的，刷新配置
      if (result.success > 0) {
        await refreshConfig();
      }
    } catch (err) {
      showAlert({
        type: 'error',
        title: '导入失败',
        message: err instanceof Error ? err.message : '文件解析失败',
      });
      setImportExportModal({ isOpen: false, mode: 'import' });
    }

    return {
      success: 0,
      failed: 0,
      skipped: 0,
      details: [],
    };
  };

  // 获取有效性状态显示
  const getValidationStatus = (sourceKey: string) => {
    const result = validationResults.find((r) => r.key === sourceKey);
    if (!result) return null;

    switch (result.status) {
      case 'validating':
        return {
          text: '检测中',
          className: 'bg-[var(--accent-soft)] text-[var(--accent)]',
          icon: '⟳',
          message: result.message,
        };
      case 'valid':
        return {
          text: '有效',
          className: 'bg-emerald-500/15 text-emerald-300',
          icon: '✓',
          message: result.message,
        };
      case 'no_results':
        return {
          text: '无法搜索',
          className: 'bg-amber-500/15 text-amber-300',
          icon: '⚠',
          message: result.message,
        };
      case 'invalid':
        return {
          text: '无效',
          className: 'bg-red-500/15 text-red-300',
          icon: '✗',
          message: result.message,
        };
      default:
        return null;
    }
  };

  // 可拖拽行封装 (dnd-kit)
  const DraggableRow = ({ source }: { source: DataSource }) => {
    const { attributes, listeners, setNodeRef, transform, transition } =
      useSortable({ id: source.key });

    const style = {
      transform: CSS.Transform.toString(transform),
      transition,
    } as React.CSSProperties;

    return (
      <tr
        ref={setNodeRef}
        style={style}
        className='hover:bg-white/[0.04] transition-colors select-none'
      >
        <td
          className='px-2 py-4 cursor-grab text-[var(--ink-secondary)]'
          style={{ touchAction: 'none' }}
          {...attributes}
          {...listeners}
        >
          <GripVertical size={16} />
        </td>
        <td className='px-2 py-4 text-center'>
          <input
            type='checkbox'
            checked={selectedSources.has(source.key)}
            onChange={(e) => handleSelectSource(source.key, e.target.checked)}
            className='w-4 h-4 accent-[var(--accent)] bg-[var(--bg-canvas)] border-[var(--border-strong)] rounded'
          />
        </td>
        <td className='px-6 py-4 whitespace-nowrap text-sm text-[var(--ink-primary)]'>
          <div className='flex items-center space-x-2'>
            <span>{source.name}</span>
            {source.from === 'config' && (
              <span
                className='px-1.5 py-0.5 text-[10px] font-medium rounded bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300'
                title='系统预设源，不可删除'
              >
                预设
              </span>
            )}
            {source.addedByPool && (
              <span
                className='px-1.5 py-0.5 text-[10px] font-medium rounded bg-sky-100 dark:bg-sky-900/30 text-sky-700 dark:text-sky-300'
                title='由候选源池自动补进或换入'
              >
                自动补充
              </span>
            )}
          </div>
        </td>
        <td className='px-6 py-4 whitespace-nowrap text-sm text-[var(--ink-primary)]'>
          {source.key}
        </td>
        <td
          className='px-6 py-4 whitespace-nowrap text-sm text-[var(--ink-primary)] max-w-48 truncate'
          title={source.api}
        >
          {source.api}
        </td>
        <td
          className='px-6 py-4 whitespace-nowrap text-sm text-[var(--ink-primary)] max-w-32 truncate'
          title={source.detail || '-'}
        >
          {source.detail || '-'}
        </td>
        <td className='px-6 py-4 whitespace-nowrap max-w-4'>
          <span
            className={`px-2 py-1 text-xs rounded-full ${
              !source.disabled
                ? 'bg-emerald-500/15 text-emerald-300'
                : source.disabledByHeartbeat
                  ? 'bg-amber-100 dark:bg-amber-900/30 text-amber-300'
                  : 'bg-red-500/15 text-red-300'
            }`}
            title={
              source.disabled && source.disabledByHeartbeat
                ? `由心跳自动禁用：${source.lastHeartbeatMessage || '接口失效'}`
                : !source.disabled && source.lastHeartbeatStatus === 'invalid'
                  ? `心跳失败 ${source.heartbeatFailCount || 1} 次，再失败将自动禁用：${source.lastHeartbeatMessage || '接口失效'}`
                  : undefined
            }
          >
            {!source.disabled
              ? source.lastHeartbeatStatus === 'invalid'
                ? '启用中 · 异常'
                : '启用中'
              : source.disabledByHeartbeat
                ? '心跳禁用'
                : '已禁用'}
          </span>
          {!!source.qualitySamples?.length && (
            <div className='text-xs text-[var(--ink-secondary)]'>
              高清样本{' '}
              {source.qualitySamples.filter((height) => height >= 720).length}/
              {source.qualitySamples.length}
            </div>
          )}
          {source.lastHeartbeatHeight && (
            <span className='text-xs text-[var(--ink-secondary)]'>
              抽测 {source.lastHeartbeatHeight}p
            </span>
          )}
          {source.lastHeartbeatSpeedMbps !== undefined && (
            <div className='mt-1 text-[10px] text-[var(--ink-secondary)]'>
              {source.lastHeartbeatSpeedMbps} Mbps
              {source.lastPeakSpeedMbps !== undefined && (
                <span
                  className='ml-1 text-amber-400'
                  title={`高峰时段测速${source.lastPeakAt ? `（${new Date(source.lastPeakAt).toLocaleString()}）` : ''}`}
                >
                  高峰 {source.lastPeakSpeedMbps} Mbps
                </span>
              )}
            </div>
          )}
        </td>
        <td className='px-6 py-4 whitespace-nowrap text-center'>
          <button
            type='button'
            role='switch'
            aria-checked={Boolean(source.is_adult)}
            aria-label={`${source.name || source.key} 成人资源标记`}
            onClick={() => handleToggleAdult(source.key)}
            disabled={isLoading(`toggleAdult_${source.key}`)}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
              source.is_adult
                ? 'bg-linear-to-r from-red-500 to-pink-500'
                : buttonStyles.toggleOff
            } ${
              isLoading(`toggleAdult_${source.key}`)
                ? 'opacity-50 cursor-not-allowed'
                : 'cursor-pointer hover:opacity-90'
            }`}
            title={source.is_adult ? '成人资源' : '普通资源'}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full ${
                buttonStyles.toggleThumb
              } transition-transform ${
                source.is_adult
                  ? buttonStyles.toggleThumbOn
                  : buttonStyles.toggleThumbOff
              }`}
            />
          </button>
        </td>
        <td className='px-6 py-4 whitespace-nowrap text-center'>
          <button
            type='button'
            role='switch'
            aria-checked={!source.disable_ad_filter}
            aria-label={`${source.name || source.key} 广告过滤`}
            onClick={() => handleToggleAdFilter(source.key)}
            disabled={isLoading(`toggleAdFilter_${source.key}`)}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
              !source.disable_ad_filter
                ? buttonStyles.toggleOn
                : buttonStyles.toggleOff
            } ${
              isLoading(`toggleAdFilter_${source.key}`)
                ? 'opacity-50 cursor-not-allowed'
                : 'cursor-pointer hover:opacity-90'
            }`}
            title={
              source.disable_ad_filter
                ? '已豁免：该源直连上游，不删广告段'
                : '已启用：通过 m3u8 过滤代理删除广告段'
            }
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full ${
                buttonStyles.toggleThumb
              } transition-transform ${
                !source.disable_ad_filter
                  ? buttonStyles.toggleThumbOn
                  : buttonStyles.toggleThumbOff
              }`}
            />
          </button>
        </td>
        <td className='px-6 py-4 whitespace-nowrap text-center'>
          <button
            type='button'
            role='switch'
            aria-checked={Boolean(source.pinned)}
            aria-label={`${source.name || source.key} 锁定视频源`}
            onClick={() => handleTogglePin(source.key)}
            disabled={isLoading(`togglePin_${source.key}`)}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
              source.pinned ? buttonStyles.toggleOn : buttonStyles.toggleOff
            } ${
              isLoading(`togglePin_${source.key}`)
                ? 'opacity-50 cursor-not-allowed'
                : 'cursor-pointer hover:opacity-90'
            }`}
            title={
              source.pinned
                ? '已锁定：候选源池换优时不会换下该源'
                : '未锁定：候选池里有明显更快的源时可能被换下'
            }
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full ${
                buttonStyles.toggleThumb
              } transition-transform ${
                source.pinned
                  ? buttonStyles.toggleThumbOn
                  : buttonStyles.toggleThumbOff
              }`}
            />
          </button>
        </td>
        <td className='px-6 py-4 whitespace-nowrap max-w-4'>
          {(() => {
            const status = getValidationStatus(source.key);
            if (!status) {
              if (source.lastHeartbeatStatus === 'valid') {
                return (
                  <span
                    className='px-2 py-1 text-xs rounded-full bg-emerald-500/15 text-emerald-300'
                    title={source.lastHeartbeatMessage || '最近一次心跳正常'}
                  >
                    💓 心跳正常
                  </span>
                );
              }
              if (source.lastHeartbeatStatus === 'invalid') {
                return (
                  <span
                    className='px-2 py-1 text-xs rounded-full bg-red-500/15 text-red-300'
                    title={source.lastHeartbeatMessage || '最近一次心跳失效'}
                  >
                    💔 心跳失效
                  </span>
                );
              }
              return (
                <span className='px-2 py-1 text-xs rounded-full bg-white/[0.08] text-[var(--ink-secondary)]'>
                  未检测
                </span>
              );
            }
            return (
              <span
                className={`px-2 py-1 text-xs rounded-full ${status.className}`}
                title={status.message}
              >
                {status.icon} {status.text}
              </span>
            );
          })()}
        </td>
        <td className='px-6 py-4 whitespace-nowrap text-right text-sm font-medium space-x-2'>
          <button
            onClick={() => handleToggleEnable(source.key)}
            disabled={isLoading(`toggleSource_${source.key}`)}
            className={`inline-flex items-center px-3 py-1.5 rounded-full text-xs font-medium ${
              !source.disabled
                ? buttonStyles.roundedDanger
                : buttonStyles.roundedSuccess
            } transition-colors ${
              isLoading(`toggleSource_${source.key}`)
                ? 'opacity-50 cursor-not-allowed'
                : ''
            }`}
          >
            {!source.disabled ? '禁用' : '启用'}
          </button>
          {source.from !== 'config' && (
            <button
              onClick={() => handleDelete(source.key)}
              disabled={isLoading(`deleteSource_${source.key}`)}
              className={`${buttonStyles.roundedSecondary} ${
                isLoading(`deleteSource_${source.key}`)
                  ? 'opacity-50 cursor-not-allowed'
                  : ''
              }`}
            >
              删除
            </button>
          )}
        </td>
      </tr>
    );
  };

  // 全选/取消全选
  const handleSelectAll = useCallback(
    (checked: boolean) => {
      if (checked) {
        const allKeys = sources.map((s) => s.key);
        setSelectedSources(new Set(allKeys));
      } else {
        setSelectedSources(new Set());
      }
    },
    [sources],
  );

  // 单个选择
  const handleSelectSource = useCallback((key: string, checked: boolean) => {
    setSelectedSources((prev) => {
      const newSelected = new Set(prev);
      if (checked) {
        newSelected.add(key);
      } else {
        newSelected.delete(key);
      }
      return newSelected;
    });
  }, []);

  // 批量操作
  const handleBatchOperation = async (
    action: 'batch_enable' | 'batch_disable' | 'batch_delete',
  ) => {
    if (selectedSources.size === 0) {
      showAlert({
        type: 'warning',
        title: '请先选择要操作的视频源',
        message: '请选择至少一个视频源',
      });
      return;
    }

    const keys = Array.from(selectedSources);
    let confirmMessage = '';
    let actionName = '';

    // 对于批量删除，检查哪些是可以删除的（from='custom'）
    if (action === 'batch_delete') {
      const deletableSources = sources.filter(
        (s) => selectedSources.has(s.key) && s.from === 'custom',
      );
      const undeletableSources = sources.filter(
        (s) => selectedSources.has(s.key) && s.from !== 'custom',
      );

      if (deletableSources.length === 0) {
        showAlert({
          type: 'warning',
          title: '无法删除',
          message:
            '❌ 选中的视频源都是系统预设源（from=config），无法删除。\n\n' +
            '💡 这些源来自「配置文件」标签页中的 JSON 配置。\n\n' +
            '如需删除，请：\n' +
            '1. 前往「配置文件」标签页\n' +
            '2. 修改或清空配置文件内容\n' +
            '3. 保存后即可删除对应的系统预设源\n\n' +
            '⚠️ 只有手动添加的自定义源可以直接删除。',
        });
        return;
      }

      if (undeletableSources.length > 0) {
        confirmMessage =
          `将删除 ${deletableSources.length} 个自定义源。\n\n` +
          `⚠️ 注意：以下 ${undeletableSources.length} 个系统预设源无法删除（需在配置文件中修改）：\n` +
          `${undeletableSources.map((s) => `• ${s.name}`).join('\n')}`;
      } else {
        confirmMessage = `确定要删除选中的 ${deletableSources.length} 个自定义视频源吗？\n\n此操作不可恢复！`;
      }
      actionName = '批量删除';
    } else {
      switch (action) {
        case 'batch_enable':
          confirmMessage = `确定要启用选中的 ${keys.length} 个视频源吗？`;
          actionName = '批量启用';
          break;
        case 'batch_disable':
          confirmMessage = `确定要禁用选中的 ${keys.length} 个视频源吗？`;
          actionName = '批量禁用';
          break;
      }
    }

    // 显示确认弹窗
    setConfirmModal({
      isOpen: true,
      title: '确认操作',
      message: confirmMessage,
      onConfirm: async () => {
        try {
          await withLoading(`batchSource_${action}`, () =>
            callSourceApi({ action, keys }),
          );

          // 对于删除操作，显示实际删除的数量
          if (action === 'batch_delete') {
            const deletableCount = sources.filter(
              (s) => selectedSources.has(s.key) && s.from === 'custom',
            ).length;
            const undeletableCount = sources.filter(
              (s) => selectedSources.has(s.key) && s.from !== 'custom',
            ).length;

            if (undeletableCount > 0) {
              showAlert({
                type: 'warning',
                title: `部分删除成功`,
                message:
                  `✅ 成功删除了 ${deletableCount} 个自定义视频源\n` +
                  `⚠️ 跳过了 ${undeletableCount} 个系统预设源\n\n` +
                  `💡 提示：系统预设源需要在「配置文件」中修改`,
                timer: 5000,
              });
            } else {
              showAlert({
                type: 'success',
                title: `${actionName}成功`,
                message: `✅ 成功删除了 ${deletableCount} 个自定义视频源`,
                timer: 2000,
              });
            }
          } else {
            showAlert({
              type: 'success',
              title: `${actionName}成功`,
              message: `${actionName}了 ${keys.length} 个视频源`,
              timer: 2000,
            });
          }

          // 重置选择状态
          setSelectedSources(new Set());
        } catch (err) {
          showAlert({
            type: 'error',
            title: `${actionName}失败`,
            message: err instanceof Error ? err.message : '操作失败',
          });
        }
        setConfirmModal({
          isOpen: false,
          title: '',
          message: '',
          onConfirm: () => {},
          onCancel: () => {},
        });
      },
      onCancel: () => {
        setConfirmModal({
          isOpen: false,
          title: '',
          message: '',
          onConfirm: () => {},
          onCancel: () => {},
        });
      },
    });
  };

  if (!config) {
    return (
      <div className='text-center text-[var(--ink-secondary)]'>加载中...</div>
    );
  }

  const trialPoolConfig = config.SourcePoolConfig;
  return (
    <div className='space-y-6'>
      <TvboxSubscriptions
        storageMode={storageMode}
        cloud={(config.SourcePoolConfig?.subscriptions || []).filter(
          (sub) => sub.format === 'tvbox',
        )}
        bridge={config.TvboxBridgeConfig}
        refreshConfig={refreshConfig}
      />
      {isOwner &&
        storageMode === 'cloud' &&
        trialPoolConfig?.subscriptions.some(
          (sub) => sub.format === 'tvbox',
        ) && (
          <TvboxTrial
            candidates={(config.SourcePool || [])
              .filter(
                (candidate) =>
                  !candidate.disabled &&
                  activeSourceOwners(candidate, trialPoolConfig, true).some(
                    (owner) => owner.format === 'tvbox',
                  ),
              )
              .map((candidate) => ({
                ...candidate,
                canPromote:
                  tvboxAdmissionCurrent(candidate, Date.now()) &&
                  candidate.lastHeartbeatStatus === 'valid' &&
                  candidate.playbackStatus === 'passed' &&
                  recentEvidence(candidate.lastPlaybackAt, Date.now()) &&
                  (candidate.consecutiveValid || 0) >= 2 &&
                  !(Date.parse(candidate.swapCooldownUntil || '') > Date.now()),
              }))}
            enabledSources={config.SourceConfig.filter(
              (source) =>
                source.tvboxBinding &&
                source.subscriptionManaged &&
                !source.disabled &&
                !source.subscriptionSuspended,
            ).map(({ key, name }) => ({ key, name }))}
            refreshConfig={refreshConfig}
          />
        )}
      {isOwner && (
        <TvboxBridge
          version={config.TvboxBridgeConfig?.updatedAt}
          refreshConfig={refreshConfig}
        />
      )}
      {isOwner && (
        <LegadoSources
          sources={config.LegadoSources}
          refreshConfig={refreshConfig}
        />
      )}
      {/* 说明提示区域 */}
      {sources.some((s) => s.from === 'config') && (
        <div className='bg-[var(--accent-soft)] border border-[var(--accent)]/25 rounded-lg p-4'>
          <div className='flex items-start space-x-3'>
            <div className='shrink-0 mt-0.5'>
              <svg
                className='w-5 h-5 text-[var(--accent)]'
                fill='currentColor'
                viewBox='0 0 20 20'
              >
                <path
                  fillRule='evenodd'
                  d='M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z'
                  clipRule='evenodd'
                />
              </svg>
            </div>
            <div className='flex-1'>
              <h4 className='text-sm font-medium text-blue-900 dark:text-blue-200 mb-1'>
                💡 关于系统预设源
              </h4>
              <p className='text-xs text-[var(--accent)]'>
                标记为「预设」的视频源来自「配置文件」标签页，无法直接删除。如需删除，请在「配置文件」中修改或清空
                JSON 配置后保存。
              </p>
            </div>
          </div>
        </div>
      )}

      <PlaybackActivity />
      {/* 视频源心跳测活面板 */}
      <div className='p-4 bg-[var(--bg-elevated)]/60 rounded-lg border border-[var(--border-subtle)] space-y-3'>
        <div className='flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3'>
          <div className='flex items-center gap-2'>
            <Activity className='w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0' />
            <h4 className='text-sm font-medium text-[var(--ink-primary)]'>
              视频源自动心跳测活
            </h4>
            <span className='text-xs text-[var(--ink-secondary)]'>
              （检测 ?ac=videolist&amp;pg=1，失效自动禁用，恢复自动启用）
            </span>
          </div>
          <div className='flex flex-wrap items-center gap-2'>
            <button
              onClick={() => handleRunHeartbeat()}
              disabled={isRunningHeartbeat}
              className={`px-3 py-1.5 text-xs rounded-lg transition-colors flex items-center gap-1.5 ${
                isRunningHeartbeat
                  ? buttonStyles.disabled
                  : buttonStyles.primary
              }`}
            >
              {isRunningHeartbeat ? (
                <>
                  <div className='w-3 h-3 border border-white border-t-transparent rounded-full animate-spin'></div>
                  <span>心跳检测中...</span>
                </>
              ) : (
                <>
                  <Activity className='w-3.5 h-3.5' />
                  <span>立即心跳检测</span>
                </>
              )}
            </button>
            <button
              onClick={handleImportPresetSources}
              disabled={isLoading('importPresetSources')}
              className={`px-3 py-1.5 text-xs rounded-lg transition-colors ${
                isLoading('importPresetSources')
                  ? buttonStyles.disabled
                  : buttonStyles.secondary
              }`}
              title='合并导入内置的 8 个常用苹果 CMS V10 影视源'
            >
              {isLoading('importPresetSources') ? '导入中...' : '导入预设源'}
            </button>
          </div>
        </div>

        <div className='flex flex-wrap items-center gap-4 text-xs text-[var(--ink-primary)]'>
          <label className='inline-flex items-center gap-2 cursor-pointer'>
            <input
              type='checkbox'
              checked={heartbeatConfig.enabled}
              onChange={(e) =>
                setHeartbeatConfig((prev) => ({
                  ...prev,
                  enabled: e.target.checked,
                }))
              }
              className='rounded accent-[var(--accent)] border-[var(--border-strong)] bg-[var(--bg-canvas)]'
            />
            <span>启用自动心跳</span>
          </label>

          <label className='inline-flex items-center gap-1.5'>
            <span>检测间隔(分钟):</span>
            <input
              type='number'
              min={5}
              max={1440}
              value={heartbeatConfig.intervalMinutes}
              onChange={(e) =>
                setHeartbeatConfig((prev) => ({
                  ...prev,
                  intervalMinutes: Number(e.target.value) || 60,
                }))
              }
              className='w-20 px-2 py-1 rounded border border-[var(--border-subtle)] hover:border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
            />
          </label>

          <label className='inline-flex items-center gap-1.5'>
            <span>低源告警阈值(&lt;):</span>
            <input
              type='number'
              min={1}
              max={100}
              value={heartbeatConfig.minValidSources}
              onChange={(e) =>
                setHeartbeatConfig((prev) => ({
                  ...prev,
                  minValidSources: Number(e.target.value) || 3,
                }))
              }
              className='w-16 px-2 py-1 rounded border border-[var(--border-subtle)] hover:border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
            />
          </label>

          <button
            onClick={handleSaveHeartbeatConfig}
            disabled={isLoading('saveHeartbeatConfig')}
            className={`px-3 py-1 text-xs rounded-md transition-colors ${
              isLoading('saveHeartbeatConfig')
                ? buttonStyles.disabled
                : buttonStyles.success
            }`}
          >
            {isLoading('saveHeartbeatConfig') ? '保存中...' : '保存心跳设置'}
          </button>
        </div>

        {heartbeatConfig.lastRunAt && heartbeatConfig.lastSummary && (
          <div className='text-xs text-[var(--ink-secondary)] flex flex-wrap gap-x-4 gap-y-1'>
            <span>
              上次心跳：{new Date(heartbeatConfig.lastRunAt).toLocaleString()}
            </span>
            <span>
              有效/已检：{heartbeatConfig.lastSummary.valid}/
              {heartbeatConfig.lastSummary.checked}
            </span>
            <span>
              当前启用：{heartbeatConfig.lastSummary.activeValidCount} 个
            </span>
            <span>
              自动禁用：{heartbeatConfig.lastSummary.disabledKeys.length} 个
            </span>
            <span>
              自动恢复：{heartbeatConfig.lastSummary.enabledKeys.length} 个
            </span>
          </div>
        )}
      </div>

      {/* 候选源池面板 */}
      <div className='p-4 bg-[var(--bg-elevated)]/60 rounded-lg border border-[var(--border-subtle)] space-y-3'>
        <button
          type='button'
          onClick={() => setPoolPanelOpen((open) => !open)}
          className='w-full flex items-center justify-between gap-3 text-left'
        >
          <div className='flex flex-wrap items-center gap-2'>
            <Database className='w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0' />
            <h4 className='text-sm font-medium text-[var(--ink-primary)]'>
              候选源池
            </h4>
            <span className='text-xs text-[var(--ink-secondary)]'>
              （候选 {poolCandidates.length}{' '}
              个，不参与搜索；有效源不足时自动补源，定期换掉较慢的源）
            </span>
          </div>
          {poolPanelOpen ? (
            <ChevronUp
              size={18}
              className='text-[var(--ink-secondary)] shrink-0'
            />
          ) : (
            <ChevronDown
              size={18}
              className='text-[var(--ink-secondary)] shrink-0'
            />
          )}
        </button>

        {poolPanelOpen && (
          <div className='space-y-3'>
            {storageMode === 'local' && (
              <div className='text-xs text-amber-700 dark:text-amber-300'>
                候选源池需要服务端存储，本地存储模式下不可用。
              </div>
            )}

            <div className='flex flex-wrap items-center gap-4 text-xs text-[var(--ink-primary)]'>
              <label className='inline-flex items-center gap-2 cursor-pointer'>
                <input
                  type='checkbox'
                  checked={poolConfig.enabled}
                  onChange={(e) =>
                    setPoolConfig((prev) => ({
                      ...prev,
                      enabled: e.target.checked,
                    }))
                  }
                  className='rounded accent-[var(--accent)] border-[var(--border-strong)] bg-[var(--bg-canvas)]'
                />
                <span>启用候选源池</span>
              </label>
              <label className='inline-flex items-center gap-1.5'>
                <input
                  type='checkbox'
                  checked={poolConfig.observationOnly === true}
                  onChange={(e) =>
                    setPoolConfig((prev) => ({
                      ...prev,
                      observationOnly: e.target.checked,
                    }))
                  }
                  className='rounded accent-[var(--accent)]'
                />
                <span title='继续检测，暂停自动补源与换优'>观察模式</span>
              </label>

              <label className='inline-flex items-center gap-1.5'>
                <span>目标启用数:</span>
                <input
                  type='number'
                  min={1}
                  max={100}
                  value={poolConfig.targetActive}
                  onChange={(e) =>
                    setPoolConfig((prev) => ({
                      ...prev,
                      targetActive: Number(e.target.value) || 1,
                    }))
                  }
                  className='w-16 px-2 py-1 rounded border border-[var(--border-subtle)] hover:border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
                />
              </label>

              <label className='inline-flex items-center gap-1.5'>
                <span>同步间隔(小时):</span>
                <input
                  type='number'
                  min={1}
                  max={720}
                  value={poolConfig.syncIntervalHours}
                  onChange={(e) =>
                    setPoolConfig((prev) => ({
                      ...prev,
                      syncIntervalHours: Number(e.target.value) || 24,
                    }))
                  }
                  className='w-20 px-2 py-1 rounded border border-[var(--border-subtle)] hover:border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
                />
              </label>

              <button
                onClick={handleSavePoolConfig}
                disabled={
                  storageMode === 'local' || isLoading('savePoolConfig')
                }
                className={`px-3 py-1 text-xs rounded-md transition-colors ${
                  storageMode === 'local' || isLoading('savePoolConfig')
                    ? buttonStyles.disabled
                    : buttonStyles.success
                }`}
              >
                {isLoading('savePoolConfig') ? '保存中...' : '保存源池设置'}
              </button>

              <button
                onClick={handleRunPool}
                disabled={storageMode === 'local' || isRunningPool}
                className={`px-3 py-1.5 text-xs rounded-lg transition-colors flex items-center gap-1.5 ${
                  storageMode === 'local' || isRunningPool
                    ? buttonStyles.disabled
                    : buttonStyles.primary
                }`}
                title='强制同步订阅 → 测活候选 → 补源 → 换优（需要几十秒到几分钟）'
              >
                {isRunningPool ? (
                  <>
                    <div className='w-3 h-3 border border-white border-t-transparent rounded-full animate-spin'></div>
                    <span>运行中...</span>
                  </>
                ) : (
                  <span>立即同步并换优</span>
                )}
              </button>
            </div>

            <div className='space-y-1.5'>
              <div className='text-xs font-medium text-[var(--ink-primary)]'>
                订阅列表（修改后点「保存源池设置」生效）
              </div>
              {poolConfig.subscriptions.map(
                (sub, index) =>
                  sub.format !== 'tvbox' && (
                    <div
                      key={`${sub.url}-${index}`}
                      className='flex flex-wrap items-center gap-2 text-xs text-[var(--ink-primary)]'
                    >
                      <input
                        type='checkbox'
                        checked={sub.enabled}
                        onChange={(e) =>
                          setPoolConfig((prev) => ({
                            ...prev,
                            subscriptions: prev.subscriptions.map((s, i) =>
                              i === index
                                ? { ...s, enabled: e.target.checked }
                                : s,
                            ),
                          }))
                        }
                        className='rounded accent-[var(--accent)] border-[var(--border-strong)] bg-[var(--bg-canvas)]'
                      />
                      <input
                        aria-label='订阅名称'
                        value={sub.name}
                        className='w-24 bg-[var(--bg-canvas)] rounded'
                        onChange={(e) =>
                          setPoolConfig((prev) => ({
                            ...prev,
                            subscriptions: prev.subscriptions.map((s, i) =>
                              i === index ? { ...s, name: e.target.value } : s,
                            ),
                          }))
                        }
                      />
                      <input
                        aria-label='订阅优先级'
                        type='number'
                        value={sub.priority ?? index}
                        className='w-14 bg-[var(--bg-canvas)] rounded'
                        onChange={(e) =>
                          setPoolConfig((prev) => ({
                            ...prev,
                            subscriptions: prev.subscriptions.map((s, i) =>
                              i === index
                                ? { ...s, priority: Number(e.target.value) }
                                : s,
                            ),
                          }))
                        }
                      />
                      <span
                        className='truncate text-[var(--ink-secondary)]'
                        title={sub.url}
                      >
                        {sub.url}
                      </span>
                      <button
                        onClick={() =>
                          setPoolConfig((prev) => ({
                            ...prev,
                            subscriptions: prev.subscriptions.filter(
                              (_, i) => i !== index,
                            ),
                          }))
                        }
                        className='shrink-0 text-red-400 hover:underline'
                      >
                        删除
                      </button>
                    </div>
                  ),
              )}
              <div className='flex flex-wrap items-center gap-2 text-xs'>
                <input
                  type='text'
                  placeholder='名称'
                  value={newSubscription.name}
                  onChange={(e) =>
                    setNewSubscription((prev) => ({
                      ...prev,
                      name: e.target.value,
                    }))
                  }
                  className='w-32 px-2 py-1 rounded border border-[var(--border-subtle)] hover:border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
                />
                <input
                  type='text'
                  placeholder='订阅地址（JSON 或 base58 文本）'
                  value={newSubscription.url}
                  onChange={(e) =>
                    setNewSubscription((prev) => ({
                      ...prev,
                      url: e.target.value,
                    }))
                  }
                  className='flex-1 min-w-48 px-2 py-1 rounded border border-[var(--border-subtle)] hover:border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
                />
                <button
                  onClick={handleAddSubscription}
                  className={buttonStyles.secondarySmall}
                >
                  添加订阅
                </button>
              </div>
            </div>

            {config && (
              <SourcePoolDetails
                config={config}
                poolConfig={poolConfig}
                action={(body) => {
                  void handlePoolAction('poolManagement', body, '操作失败');
                }}
              />
            )}

            {poolConfig.lastRunAt && poolConfig.lastSummary && (
              <div className='text-xs text-[var(--ink-secondary)] space-y-1'>
                <div className='flex flex-wrap gap-x-4 gap-y-1'>
                  <span>
                    上次运行：{new Date(poolConfig.lastRunAt).toLocaleString()}
                  </span>
                  {poolConfig.lastSyncAt && (
                    <span>
                      上次同步：
                      {new Date(poolConfig.lastSyncAt).toLocaleString()}
                    </span>
                  )}
                  <span>
                    同步 +{poolConfig.lastSummary.syncAdded} / -
                    {poolConfig.lastSummary.syncRemoved}
                  </span>
                  <span>
                    测活有效：{poolConfig.lastSummary.probedValid}/
                    {poolConfig.lastSummary.probed}
                  </span>
                  <span>
                    移除失效：{(poolConfig.lastSummary.prunedKeys ?? []).length}{' '}
                    个
                  </span>
                  <span>
                    当前启用：{poolConfig.lastSummary.activeValidCount} 个
                  </span>
                </div>
                {poolConfig.lastSummary.syncErrors.length > 0 && (
                  <div className='text-red-400'>
                    订阅同步失败：{poolConfig.lastSummary.syncErrors.join('；')}
                  </div>
                )}
                {poolConfig.lastSummary.promoted.map((p) => (
                  <div key={`promoted-${p.key}`}>
                    补进：{p.name}
                    {p.speedMbps !== undefined && `（${p.speedMbps} Mbps）`}
                  </div>
                ))}
                {poolConfig.lastSummary.swapped.map((w) => (
                  <div key={`swapped-${w.in.key}`}>
                    换优：{w.out.name}
                    {w.out.speedMbps !== undefined &&
                      `（${w.out.speedMbps} Mbps）`}{' '}
                    换成 {w.in.name}
                    {w.in.speedMbps !== undefined &&
                      `（${w.in.speedMbps} Mbps）`}
                  </div>
                ))}
              </div>
            )}

            <p className='text-xs text-[var(--ink-secondary)]'>
              本次移除的地址可在下次同步恢复；永久忽略需在候选质量面板操作。
            </p>
            <div className='border border-[var(--border-subtle)] rounded-lg max-h-80 overflow-y-auto overflow-x-auto relative'>
              <table className='min-w-full divide-y divide-[var(--border-subtle)]'>
                <thead className='bg-[var(--bg-elevated)] sticky top-0 z-10'>
                  <tr>
                    {[
                      '名称',
                      '来源',
                      '状态',
                      '速度',
                      '延迟',
                      '连续有效',
                      '操作',
                    ].map((label) => (
                      <th
                        key={label}
                        className={`px-4 py-2 text-xs font-medium text-[var(--ink-secondary)] uppercase tracking-wider ${
                          label === '操作' ? 'text-right' : 'text-left'
                        }`}
                      >
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className='divide-y divide-[var(--border-subtle)]'>
                  {poolCandidates.length === 0 && (
                    <tr>
                      <td
                        colSpan={7}
                        className='px-4 py-6 text-center text-xs text-[var(--ink-secondary)]'
                      >
                        候选池为空，点「立即同步并换优」拉取订阅
                      </td>
                    </tr>
                  )}
                  {poolCandidates.map((candidate) => (
                    <tr key={candidate.key}>
                      <td
                        className='px-4 py-2 whitespace-nowrap text-sm text-[var(--ink-primary)] max-w-48 truncate'
                        title={candidate.api}
                      >
                        {candidate.name}
                      </td>
                      <td className='px-4 py-2 whitespace-nowrap text-xs text-[var(--ink-secondary)]'>
                        {candidate.origin === 'demoted'
                          ? '换下的正式源'
                          : candidate.origin}
                      </td>
                      <td className='px-4 py-2 whitespace-nowrap text-xs'>
                        <span
                          className={`px-2 py-1 rounded-full ${
                            candidate.lastHeartbeatStatus === 'valid'
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : candidate.lastHeartbeatStatus === 'invalid'
                                ? 'bg-red-500/15 text-red-300'
                                : 'bg-white/[0.08] text-[var(--ink-secondary)]'
                          }`}
                          title={candidate.lastHeartbeatMessage}
                        >
                          {candidate.lastHeartbeatStatus === 'valid'
                            ? '有效'
                            : candidate.lastHeartbeatStatus === 'invalid'
                              ? '失效'
                              : '未检测'}
                        </span>
                      </td>
                      <td className='px-4 py-2 whitespace-nowrap text-xs text-[var(--ink-primary)]'>
                        {candidate.lastHeartbeatSpeedMbps !== undefined
                          ? `${candidate.lastHeartbeatSpeedMbps} Mbps`
                          : '-'}
                        {candidate.lastPeakSpeedMbps !== undefined && (
                          <span
                            className='ml-1 text-amber-400'
                            title={`高峰时段测速${candidate.lastPeakAt ? `（${new Date(candidate.lastPeakAt).toLocaleString()}）` : ''}`}
                          >
                            高峰 {candidate.lastPeakSpeedMbps} Mbps
                          </span>
                        )}
                      </td>
                      <td className='px-4 py-2 whitespace-nowrap text-xs text-[var(--ink-primary)]'>
                        {candidate.lastHeartbeatLatencyMs !== undefined
                          ? `${candidate.lastHeartbeatLatencyMs} ms`
                          : '-'}
                      </td>
                      <td className='px-4 py-2 whitespace-nowrap text-xs text-[var(--ink-primary)]'>
                        {candidate.consecutiveValid || 0}
                        <span className='ml-1 text-[var(--ink-secondary)]'>
                          {candidate.playbackStatus === 'passed'
                            ? '播放通过'
                            : candidate.playbackStatus === 'failed'
                              ? '播放失败'
                              : '待验证'}
                        </span>
                      </td>
                      <td className='px-4 py-2 whitespace-nowrap text-right text-xs space-x-2'>
                        <button
                          onClick={() => handlePromoteCandidate(candidate.key)}
                          disabled={isLoading(
                            `promoteCandidate_${candidate.key}`,
                          )}
                          className={`${buttonStyles.roundedSuccess} ${
                            isLoading(`promoteCandidate_${candidate.key}`)
                              ? 'opacity-50 cursor-not-allowed'
                              : ''
                          }`}
                        >
                          提为正式源
                        </button>
                        <button
                          onClick={() => handleRemoveCandidate(candidate.key)}
                          disabled={isLoading(
                            `removeCandidate_${candidate.key}`,
                          )}
                          className={`${buttonStyles.roundedSecondary} ${
                            isLoading(`removeCandidate_${candidate.key}`)
                              ? 'opacity-50 cursor-not-allowed'
                              : ''
                          }`}
                        >
                          本次移除
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* 添加视频源表单 */}
      <div className='flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4'>
        <h4 className='text-sm font-medium text-[var(--ink-primary)]'>
          视频源列表
        </h4>
        <div className='flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-2'>
          {/* 批量操作按钮 - 移动端显示在下一行，PC端显示在左侧 */}
          {selectedSources.size > 0 && (
            <>
              <div className='flex flex-wrap items-center gap-3 order-2 sm:order-1'>
                <span className='text-sm text-[var(--ink-secondary)]'>
                  <span className='sm:hidden'>已选 {selectedSources.size}</span>
                  <span className='hidden sm:inline'>
                    已选择 {selectedSources.size} 个视频源
                  </span>
                </span>
                <button
                  onClick={() => handleBatchOperation('batch_enable')}
                  disabled={isLoading('batchSource_batch_enable')}
                  className={`px-3 py-1 text-sm ${
                    isLoading('batchSource_batch_enable')
                      ? buttonStyles.disabled
                      : buttonStyles.success
                  }`}
                >
                  {isLoading('batchSource_batch_enable')
                    ? '启用中...'
                    : '批量启用'}
                </button>
                <button
                  onClick={() => handleBatchOperation('batch_disable')}
                  disabled={isLoading('batchSource_batch_disable')}
                  className={`px-3 py-1 text-sm ${
                    isLoading('batchSource_batch_disable')
                      ? buttonStyles.disabled
                      : buttonStyles.warning
                  }`}
                >
                  {isLoading('batchSource_batch_disable')
                    ? '禁用中...'
                    : '批量禁用'}
                </button>
                <button
                  onClick={() => handleBatchOperation('batch_delete')}
                  disabled={isLoading('batchSource_batch_delete')}
                  className={`px-3 py-1 text-sm ${
                    isLoading('batchSource_batch_delete')
                      ? buttonStyles.disabled
                      : buttonStyles.danger
                  }`}
                >
                  {isLoading('batchSource_batch_delete')
                    ? '删除中...'
                    : '批量删除'}
                </button>
                <button
                  onClick={() => handleBatchMarkAdult(true)}
                  disabled={isLoading('batchSource_mark_adult')}
                  className={`px-3 py-1 text-sm rounded-lg transition-colors flex items-center space-x-1 ${
                    isLoading('batchSource_mark_adult')
                      ? 'bg-white/[0.1] text-[var(--ink-secondary)] opacity-50 cursor-not-allowed'
                      : 'bg-linear-to-r from-red-500 to-pink-500 hover:from-red-600 hover:to-pink-600 text-white'
                  }`}
                  title='将选中的视频源标记为成人资源'
                >
                  <span className='text-base'>🔞</span>
                  {isLoading('batchSource_mark_adult')
                    ? '标记中...'
                    : '标记成人'}
                </button>
                <button
                  onClick={() => handleBatchMarkAdult(false)}
                  disabled={isLoading('batchSource_unmark_adult')}
                  className={`px-3 py-1 text-sm ${
                    isLoading('batchSource_unmark_adult')
                      ? buttonStyles.disabled
                      : buttonStyles.secondary
                  }`}
                  title='将选中的视频源标记为普通资源'
                >
                  {isLoading('batchSource_unmark_adult')
                    ? '取消中...'
                    : '取消标记'}
                </button>
              </div>
              <div className='hidden sm:block w-px h-6 bg-[var(--border-subtle)] order-2'></div>
            </>
          )}
          <div className='flex items-center gap-2 order-1 sm:order-2'>
            <button
              onClick={() =>
                setImportExportModal({ isOpen: true, mode: 'import' })
              }
              className='px-3 py-1 text-sm rounded-lg transition-colors flex items-center space-x-1 bg-linear-to-r from-blue-600 to-cyan-500 hover:from-blue-700 hover:to-cyan-600 text-white'
              title='从 JSON 文件导入视频源'
            >
              <Upload className='w-4 h-4' />
              <span className='hidden sm:inline'>导入视频源</span>
              <span className='sm:hidden'>导入</span>
            </button>
            <button
              onClick={() =>
                setImportExportModal({ isOpen: true, mode: 'export' })
              }
              className='px-3 py-1 text-sm rounded-lg transition-colors flex items-center space-x-1 bg-linear-to-r from-green-600 to-emerald-500 hover:from-green-700 hover:to-emerald-600 text-white'
              title={
                selectedSources.size > 0
                  ? `导出选中的 ${selectedSources.size} 个视频源`
                  : '导出所有视频源'
              }
            >
              <Download className='w-4 h-4' />
              <span className='hidden sm:inline'>
                {selectedSources.size > 0
                  ? `导出已选(${selectedSources.size})`
                  : '导出视频源'}
              </span>
              <span className='sm:hidden'>导出</span>
            </button>
            <button
              onClick={() => setShowValidationModal(true)}
              disabled={isValidating}
              className={`px-3 py-1 text-sm rounded-lg transition-colors flex items-center space-x-1 ${
                isValidating ? buttonStyles.disabled : buttonStyles.primary
              }`}
            >
              {isValidating ? (
                <>
                  <div className='w-3 h-3 border border-white border-t-transparent rounded-full animate-spin'></div>
                  <span>检测中...</span>
                </>
              ) : (
                '有效性检测'
              )}
            </button>
            {/* 选中失效源按钮 - 只在有检测结果且存在失效源时显示 */}
            {!isValidating && invalidSourceCount > 0 && (
              <button
                onClick={handleSelectInvalidSources}
                className='px-3 py-1 text-sm rounded-lg transition-colors flex items-center space-x-1.5 bg-linear-to-r from-orange-500 to-red-500 hover:from-orange-600 hover:to-red-600 text-white shadow-sm hover:shadow-md'
                title={`一键选中 ${invalidSourceCount} 个失效或无法搜索的视频源`}
              >
                <svg
                  className='w-4 h-4'
                  fill='none'
                  stroke='currentColor'
                  viewBox='0 0 24 24'
                >
                  <path
                    strokeLinecap='round'
                    strokeLinejoin='round'
                    strokeWidth={2}
                    d='M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z'
                  />
                </svg>
                <span className='hidden sm:inline'>
                  选中失效源({invalidSourceCount})
                </span>
                <span className='sm:hidden'>{invalidSourceCount}</span>
              </button>
            )}
            <button
              onClick={() => setShowAddForm(!showAddForm)}
              className={
                showAddForm ? buttonStyles.secondary : buttonStyles.success
              }
            >
              {showAddForm ? '取消' : '添加视频源'}
            </button>
          </div>
        </div>
      </div>

      {showAddForm && (
        <div className='p-4 bg-[var(--bg-elevated)] rounded-lg border border-[var(--border-subtle)] space-y-4'>
          <div className='grid grid-cols-1 sm:grid-cols-2 gap-4'>
            <input
              type='text'
              placeholder='名称'
              value={newSource.name}
              onChange={(e) => {
                const name = e.target.value;
                setNewSource((prev) => ({
                  ...prev,
                  name,
                  // 智能检测:如果名称以 AV-、成人、伦理 等开头,自动标记为成人资源
                  is_adult:
                    /^(AV-|成人|伦理|福利|里番|R18)/i.test(name) ||
                    prev.is_adult,
                }));
              }}
              className='px-3 py-2 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
            />
            <input
              type='text'
              placeholder='Key'
              value={newSource.key}
              onChange={(e) =>
                setNewSource((prev) => ({ ...prev, key: e.target.value }))
              }
              className='px-3 py-2 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
            />
            <input
              type='text'
              placeholder='API 地址'
              value={newSource.api}
              onChange={(e) =>
                setNewSource((prev) => ({ ...prev, api: e.target.value }))
              }
              className='px-3 py-2 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
            />
            <input
              type='text'
              placeholder='Detail 地址（选填）'
              value={newSource.detail}
              onChange={(e) =>
                setNewSource((prev) => ({ ...prev, detail: e.target.value }))
              }
              className='px-3 py-2 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg bg-[var(--bg-canvas)] text-[var(--ink-primary)]'
            />
          </div>

          {/* 成人资源标记 */}
          <div className='flex items-center justify-between p-3 bg-[var(--bg-canvas)] rounded-lg border border-[var(--border-subtle)]'>
            <div className='flex items-center space-x-2'>
              <span className='text-sm font-medium text-[var(--ink-primary)]'>
                标记为成人资源
              </span>
              {newSource.is_adult && (
                <span className='px-2 py-0.5 text-xs font-medium rounded-full bg-red-500/15 text-red-300'>
                  成人
                </span>
              )}
            </div>
            <button
              type='button'
              role='switch'
              aria-checked={Boolean(newSource.is_adult)}
              aria-label='标记为成人资源'
              onClick={() =>
                setNewSource((prev) => ({ ...prev, is_adult: !prev.is_adult }))
              }
              className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
                newSource.is_adult
                  ? 'bg-linear-to-r from-red-500 to-pink-500'
                  : buttonStyles.toggleOff
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full ${
                  buttonStyles.toggleThumb
                } transition-transform ${
                  newSource.is_adult
                    ? buttonStyles.toggleThumbOn
                    : buttonStyles.toggleThumbOff
                }`}
              />
            </button>
          </div>

          <div className='flex justify-end'>
            <button
              onClick={handleAddSource}
              disabled={
                !newSource.name ||
                !newSource.key ||
                !newSource.api ||
                isLoading('addSource')
              }
              className={`w-full sm:w-auto px-4 py-2 ${
                !newSource.name ||
                !newSource.key ||
                !newSource.api ||
                isLoading('addSource')
                  ? buttonStyles.disabled
                  : buttonStyles.success
              }`}
            >
              {isLoading('addSource') ? '添加中...' : '添加'}
            </button>
          </div>
        </div>
      )}

      {/* 视频源表格 */}
      <div
        className='border border-[var(--border-subtle)] rounded-lg max-h-112 overflow-y-auto overflow-x-auto relative'
        data-table='source-list'
      >
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragEnd={handleDragEnd}
          autoScroll={false}
          modifiers={[restrictToVerticalAxis, restrictToParentElement]}
        >
          <table className='min-w-full divide-y divide-[var(--border-subtle)]'>
            <thead className='bg-[var(--bg-elevated)] sticky top-0 z-10'>
              <tr>
                <th className='w-8' />
                <th className='w-12 px-2 py-3 text-center'>
                  <input
                    type='checkbox'
                    checked={selectAll}
                    onChange={(e) => handleSelectAll(e.target.checked)}
                    className='w-4 h-4 accent-[var(--accent)] bg-[var(--bg-canvas)] border-[var(--border-strong)] rounded'
                  />
                </th>
                <th className='px-6 py-3 text-left text-xs font-medium text-[var(--ink-secondary)] uppercase tracking-wider'>
                  名称
                </th>
                <th className='px-6 py-3 text-left text-xs font-medium text-[var(--ink-secondary)] uppercase tracking-wider'>
                  Key
                </th>
                <th className='px-6 py-3 text-left text-xs font-medium text-[var(--ink-secondary)] uppercase tracking-wider'>
                  API 地址
                </th>
                <th className='px-6 py-3 text-left text-xs font-medium text-[var(--ink-secondary)] uppercase tracking-wider'>
                  Detail 地址
                </th>
                <th className='px-6 py-3 text-left text-xs font-medium text-[var(--ink-secondary)] uppercase tracking-wider'>
                  状态
                </th>
                <th className='px-6 py-3 text-center text-xs font-medium text-[var(--ink-secondary)] uppercase tracking-wider'>
                  成人资源
                </th>
                <th
                  className='px-6 py-3 text-center text-xs font-medium text-[var(--ink-secondary)] uppercase tracking-wider'
                  title='关闭后该源将跳过 m3u8 广告过滤代理，直连上游'
                >
                  广告过滤
                </th>
                <th
                  className='px-6 py-3 text-center text-xs font-medium text-[var(--ink-secondary)] uppercase tracking-wider'
                  title='锁定后，候选源池换优时永不换下该源'
                >
                  锁定
                </th>
                <th className='px-6 py-3 text-left text-xs font-medium text-[var(--ink-secondary)] uppercase tracking-wider'>
                  有效性
                </th>
                <th className='px-6 py-3 text-right text-xs font-medium text-[var(--ink-secondary)] uppercase tracking-wider'>
                  操作
                </th>
              </tr>
            </thead>
            <SortableContext
              items={sources.map((s) => s.key)}
              strategy={verticalListSortingStrategy}
            >
              <tbody className='divide-y divide-[var(--border-subtle)]'>
                {sources.map((source) => (
                  <DraggableRow key={source.key} source={source} />
                ))}
              </tbody>
            </SortableContext>
          </table>
        </DndContext>
      </div>

      {/* 保存排序按钮 */}
      {orderChanged && (
        <div className='flex justify-end'>
          <button
            onClick={handleSaveOrder}
            disabled={isLoading('saveSourceOrder')}
            className={`px-3 py-1.5 text-sm ${
              isLoading('saveSourceOrder')
                ? buttonStyles.disabled
                : buttonStyles.primary
            }`}
          >
            {isLoading('saveSourceOrder') ? '保存中...' : '保存排序'}
          </button>
        </div>
      )}

      {/* 有效性检测弹窗 */}
      {showValidationModal &&
        createPortal(
          <div
            className='fixed inset-0 bg-black/65 backdrop-blur-sm flex items-center justify-center z-50 p-4'
            onClick={() => setShowValidationModal(false)}
          >
            <div
              role='dialog'
              aria-modal='true'
              aria-label='视频源有效性检测'
              className='bg-[var(--bg-elevated)] backdrop-blur-xl border border-[var(--border-strong)] rounded-2xl shadow-[0_24px_64px_rgba(0,0,0,0.6)] p-6 w-full max-w-md'
              onClick={(e) => e.stopPropagation()}
            >
              <div className='flex items-center justify-between mb-4'>
                <h3 className='text-lg font-semibold text-[var(--ink-primary)]'>
                  视频源有效性检测
                </h3>
                <button
                  type='button'
                  aria-label='关闭'
                  onClick={() => setShowValidationModal(false)}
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
              <p className='text-sm text-[var(--ink-secondary)] mb-4'>
                请输入检测用的搜索关键词
              </p>
              <div className='space-y-4'>
                <input
                  type='text'
                  placeholder='请输入搜索关键词'
                  value={searchKeyword}
                  onChange={(e) => setSearchKeyword(e.target.value)}
                  className='w-full px-3 py-2 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg bg-[var(--bg-canvas)] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]'
                  onKeyPress={(e) =>
                    e.key === 'Enter' && handleValidateSources()
                  }
                />
                <div className='flex justify-end space-x-3'>
                  <button
                    type='button'
                    onClick={() => setShowValidationModal(false)}
                    className={`px-4 py-2 ${buttonStyles.secondary}`}
                  >
                    取消
                  </button>
                  <button
                    type='button'
                    onClick={handleValidateSources}
                    disabled={!searchKeyword.trim()}
                    className={`px-4 py-2 ${
                      !searchKeyword.trim()
                        ? buttonStyles.disabled
                        : buttonStyles.primary
                    }`}
                  >
                    开始检测
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* 通用弹窗组件 */}
      <AlertModal
        isOpen={alertModal.isOpen}
        onClose={hideAlert}
        type={alertModal.type}
        title={alertModal.title}
        message={alertModal.message}
        timer={alertModal.timer}
        showConfirm={alertModal.showConfirm}
        onConfirm={alertModal.onConfirm}
        confirmText={alertModal.confirmText}
        cancelText={alertModal.cancelText}
      />

      {/* 导入导出模态框 */}
      {importExportModal.isOpen && (
        <ImportExportModal
          isOpen={importExportModal.isOpen}
          mode={importExportModal.mode}
          onClose={() =>
            setImportExportModal({ isOpen: false, mode: 'import' })
          }
          onImport={handleImportSources}
          onExport={handleExportSources}
          result={importExportModal.result}
        />
      )}

      {/* 批量操作确认弹窗 */}
      {confirmModal.isOpen &&
        createPortal(
          <div
            className='fixed inset-0 bg-black/65 backdrop-blur-sm z-50 flex items-center justify-center p-4'
            onClick={confirmModal.onCancel}
          >
            <div
              role='dialog'
              aria-modal='true'
              aria-label={confirmModal.title || '确认操作'}
              className='bg-[var(--bg-elevated)] backdrop-blur-xl border border-[var(--border-strong)] rounded-2xl shadow-[0_24px_64px_rgba(0,0,0,0.6)] max-w-md w-full'
              onClick={(e) => e.stopPropagation()}
            >
              <div className='p-6'>
                <div className='flex items-center justify-between mb-4'>
                  <h3 className='text-lg font-semibold text-[var(--ink-primary)]'>
                    {confirmModal.title}
                  </h3>
                  <button
                    type='button'
                    aria-label='关闭'
                    onClick={confirmModal.onCancel}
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
                  <p className='text-sm text-[var(--ink-secondary)] whitespace-pre-line'>
                    {confirmModal.message}
                  </p>
                </div>

                {/* 操作按钮 */}
                <div className='flex justify-end space-x-3'>
                  <button
                    type='button'
                    onClick={confirmModal.onCancel}
                    className={`px-4 py-2 text-sm font-medium ${buttonStyles.secondary}`}
                  >
                    取消
                  </button>
                  <button
                    type='button'
                    onClick={confirmModal.onConfirm}
                    disabled={
                      isLoading('batchSource_batch_enable') ||
                      isLoading('batchSource_batch_disable') ||
                      isLoading('batchSource_batch_delete')
                    }
                    className={`px-4 py-2 text-sm font-medium ${
                      isLoading('batchSource_batch_enable') ||
                      isLoading('batchSource_batch_disable') ||
                      isLoading('batchSource_batch_delete')
                        ? buttonStyles.disabled
                        : buttonStyles.primary
                    }`}
                  >
                    {isLoading('batchSource_batch_enable') ||
                    isLoading('batchSource_batch_disable') ||
                    isLoading('batchSource_batch_delete')
                      ? '操作中...'
                      : '确认'}
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
};

export { VideoSourceConfig };
export default VideoSourceConfig;
