export interface ShortcutEntry {
  category: string;
  items: { keys: string; description: string }[];
}

export const SHORTCUTS_DATA: ShortcutEntry[] = [
  {
    category: '播放控制',
    items: [
      { keys: 'Space / K', description: '播放 / 暂停' },
      { keys: '←', description: '快退 5 秒' },
      { keys: '→', description: '快进 5 秒' },
      { keys: '↑', description: '音量增加' },
      { keys: '↓', description: '音量减少' },
      { keys: '[ / ]', description: '降低 / 提高倍速' },
      { keys: '长按画面', description: '临时 2.0x 倍速' },
    ],
  },
  {
    category: '画面与显示',
    items: [
      { keys: 'F', description: '切换全屏' },
      { keys: 'T', description: '切换网页全屏' },
      { keys: 'M', description: '静音 / 取消静音' },
      { keys: 'D', description: '开关弹幕' },
      { keys: 'Esc', description: '关闭面板 / 退出网页全屏' },
      { keys: '?', description: '显示快捷键帮助' },
    ],
  },
  {
    category: '剧集导航',
    items: [
      { keys: 'N', description: '下一集' },
      { keys: 'Alt + ←', description: '上一集' },
      { keys: 'Alt + →', description: '下一集' },
    ],
  },
];
