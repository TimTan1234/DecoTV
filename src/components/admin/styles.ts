// 统一按钮样式系统（基于 DecoTV 语义令牌）
export const buttonStyles = {
  // 主要操作按钮 - 用于配置、设置、确认等
  primary:
    'px-3 py-1.5 text-sm font-medium bg-[var(--action)] text-[var(--action-ink)] hover:opacity-90 rounded-lg transition-opacity',
  // 成功操作按钮 - 用于添加、启用、保存等
  success:
    'px-3 py-1.5 text-sm font-medium bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg transition-colors',
  // 危险操作按钮 - 用于删除、禁用、重置等
  danger:
    'px-3 py-1.5 text-sm font-medium bg-red-600 hover:bg-red-500 text-white rounded-lg transition-colors',
  // 次要操作按钮 - 用于取消、关闭等
  secondary:
    'px-3 py-1.5 text-sm font-medium bg-[var(--bg-elevated)] hover:bg-white/[0.12] text-[var(--ink-primary)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-lg transition-colors',
  // 警告操作按钮 - 用于批量禁用等
  warning:
    'px-3 py-1.5 text-sm font-medium bg-amber-600 hover:bg-amber-500 text-white rounded-lg transition-colors',
  // 小尺寸主要按钮
  primarySmall:
    'px-2 py-1 text-xs font-medium bg-[var(--action)] text-[var(--action-ink)] hover:opacity-90 rounded-md transition-opacity',
  // 小尺寸成功按钮
  successSmall:
    'px-2 py-1 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white rounded-md transition-colors',
  // 小尺寸危险按钮
  dangerSmall:
    'px-2 py-1 text-xs font-medium bg-red-600 hover:bg-red-500 text-white rounded-md transition-colors',
  // 小尺寸次要按钮
  secondarySmall:
    'px-2 py-1 text-xs font-medium bg-[var(--bg-elevated)] hover:bg-white/[0.12] text-[var(--ink-primary)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] rounded-md transition-colors',
  // 小尺寸警告按钮
  warningSmall:
    'px-2 py-1 text-xs font-medium bg-amber-600 hover:bg-amber-500 text-white rounded-md transition-colors',
  // 圆角小按钮（用于表格操作）
  roundedPrimary:
    'inline-flex items-center px-3 py-1.5 rounded-full text-xs font-medium bg-[var(--accent-soft)] text-[var(--accent)] hover:bg-[var(--accent)]/25 border border-[var(--accent)]/25 transition-colors',
  roundedSuccess:
    'inline-flex items-center px-3 py-1.5 rounded-full text-xs font-medium bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25 border border-emerald-500/25 transition-colors',
  roundedDanger:
    'inline-flex items-center px-3 py-1.5 rounded-full text-xs font-medium bg-red-500/15 text-red-300 hover:bg-red-500/25 border border-red-500/25 transition-colors',
  roundedSecondary:
    'inline-flex items-center px-3 py-1.5 rounded-full text-xs font-medium bg-white/[0.06] text-[var(--ink-secondary)] hover:bg-white/[0.12] hover:text-[var(--ink-primary)] border border-[var(--border-subtle)] transition-colors',
  roundedWarning:
    'inline-flex items-center px-3 py-1.5 rounded-full text-xs font-medium bg-amber-500/15 text-amber-300 hover:bg-amber-500/25 border border-amber-500/25 transition-colors',
  roundedPurple:
    'inline-flex items-center px-3 py-1.5 rounded-full text-xs font-medium bg-purple-500/15 text-purple-300 hover:bg-purple-500/25 border border-purple-500/25 transition-colors',
  // 禁用状态
  disabled:
    'px-3 py-1.5 text-sm font-medium bg-white/[0.08] text-[var(--ink-secondary)] opacity-50 cursor-not-allowed rounded-lg transition-colors',
  disabledSmall:
    'px-2 py-1 text-xs font-medium bg-white/[0.08] text-[var(--ink-secondary)] opacity-50 cursor-not-allowed rounded-md transition-colors',
  // 开关按钮样式
  toggleOn: 'bg-emerald-500',
  toggleOff: 'bg-white/[0.14]',
  toggleThumb: 'bg-white',
  toggleThumbOn: 'translate-x-6',
  toggleThumbOff: 'translate-x-1',
  // 快速操作按钮样式
  quickAction:
    'px-3 py-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] hover:bg-white/[0.08] rounded-md transition-colors',
};
