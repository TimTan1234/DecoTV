/** @jest-environment node */
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const SourcePoolDetails =
  require('../src/components/admin/SourcePoolDetails').default;
test('management renders subscription status, suggestions, quality, cooldown and waiting controls', () => {
  const candidate = {
    key: 'a',
    name: 'Candidate A',
    api: 'https://a.example.com/api',
    origin: 'sub',
    from: 'custom',
    playbackHistory: [{ at: '2026-01-01', passed: true, speedMbps: 8 }],
  };
  const summary = {
    synced: false,
    syncAdded: 0,
    syncRemoved: 0,
    syncErrors: [],
    probed: 0,
    probedValid: 0,
    prunedKeys: [],
    poolSize: 1,
    activeValidCount: 0,
    promoted: [],
    swapped: [],
    suggestedPromoted: [{ key: 'a', name: 'Candidate A' }],
    suggestedSwapped: [],
  };
  const poolConfig = {
    enabled: true,
    targetActive: 20,
    syncIntervalHours: 24,
    subscriptions: [
      {
        subscriptionId: 'sub',
        name: 'Subscription A',
        url: 'https://sub.example.com',
        enabled: true,
        revision: 1,
        lastValidCount: 100,
        pendingSnapshot: { id: 'pending', sites: [], at: '2026-01-01' },
      },
    ],
    waiting: [candidate],
    evictions: {
      a: { candidate, count: 1, retryAt: '2026-01-01', ignored: true },
    },
    decisionHistory: [
      {
        at: '2026-01-01',
        observation: true,
        summary,
        decisions: [
          {
            key: 'a',
            reason: 'playback_unverified',
            samples: 1,
            successRate: 1,
          },
        ],
      },
    ],
  };
  const html = renderToStaticMarkup(
    React.createElement(SourcePoolDetails, {
      config: { SourceConfig: [], SourcePool: [candidate] },
      poolConfig,
      action: () => {},
    }),
  );
  for (const label of [
    '单独重试',
    '确认应用此快照',
    '查看快照差异',
    '候选质量与备用线路',
    '满池等待队列',
    '解除忽略并待验证',
    '实际操作、观察建议与决策历史',
    '尚无播放通过证据',
    '建议补源',
  ])
    expect(html).toContain(label);
});

test('fix management displays unresolved binding control, paused status and true sync changes', () => {
  const legacy = {
    key: 'legacy',
    name: 'Legacy',
    api: 'https://legacy.example.com/api',
    origin: 'old',
    from: 'custom',
    legacyUnresolved: true,
    sources: [],
  };
  const html = renderToStaticMarkup(
    React.createElement(SourcePoolDetails, {
      config: { SourceConfig: [], SourcePool: [legacy] },
      poolConfig: {
        subscriptions: [],
        targetActive: 20,
        waiting: [
          {
            ...legacy,
            key: 'paused',
            legacyUnresolved: false,
            capacityState: 'paused',
          },
        ],
        lastSummary: { syncAdded: 20, syncRemoved: 20 },
      },
      action: () => {},
    }),
  );
  expect(html).toContain('旧候选来源待确认');
  expect(html).toContain('确认旧候选来源');
  expect(html).toContain('来源暂停（不占活跃容量）');
  expect(html).toContain('新增 20');
  expect(html).toContain('删除 20');
});
