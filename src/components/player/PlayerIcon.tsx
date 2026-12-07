import React from 'react';

// 图标取自 prototype/player.html，24x24 视口，使用 currentColor 填充
const ICONS = {
  play: (
    <path d='M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z' />
  ),
  pause: (
    <>
      <rect x='6' y='5' width='4' height='14' rx='1.2' />
      <rect x='14' y='5' width='4' height='14' rx='1.2' />
    </>
  ),
  next: (
    <path d='M6 6.5v11a1 1 0 0 0 1.53.85L16 13v4.5a1 1 0 0 0 2 0v-11a1 1 0 0 0-2 0V11L7.53 5.65A1 1 0 0 0 6 6.5Z' />
  ),
  vol: (
    <path d='M4 9.5v5a1 1 0 0 0 1 1h3l4.4 3.5a1 1 0 0 0 1.6-.8V5.8a1 1 0 0 0-1.6-.8L8 8.5H5a1 1 0 0 0-1 1Zm12.5-3.1a1 1 0 0 1 1.4.1 8 8 0 0 1 0 11 1 1 0 1 1-1.5-1.3 6 6 0 0 0 0-8.4 1 1 0 0 1 .1-1.4Z' />
  ),
  mute: (
    <path d='M4 9.5v5a1 1 0 0 0 1 1h3l4.4 3.5a1 1 0 0 0 1.6-.8V5.8a1 1 0 0 0-1.6-.8L8 8.5H5a1 1 0 0 0-1 1Zm12.3-.2a1 1 0 0 1 1.4 0L19 10.6l1.3-1.3a1 1 0 1 1 1.4 1.4L20.4 12l1.3 1.3a1 1 0 0 1-1.4 1.4L19 13.4l-1.3 1.3a1 1 0 0 1-1.4-1.4l1.3-1.3-1.3-1.3a1 1 0 0 1 0-1.4Z' />
  ),
  fs: (
    <path d='M4 9V5a1 1 0 0 1 1-1h4v2H6v3H4Zm11-5h4a1 1 0 0 1 1 1v4h-2V6h-3V4ZM4 15h2v3h3v2H5a1 1 0 0 1-1-1v-4Zm14 0h2v4a1 1 0 0 1-1 1h-4v-2h3v-3Z' />
  ),
  fsExit: (
    <path d='M7 4h2v4a1 1 0 0 1-1 1H4V7h3V4Zm8 0h2v3h3v2h-4a1 1 0 0 1-1-1V4ZM4 15h4a1 1 0 0 1 1 1v4H7v-3H4v-2Zm12 0h4v2h-3v3h-2v-4a1 1 0 0 1 1-1Z' />
  ),
  theater: (
    <path d='M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm2 0v10h14V7H5Z' />
  ),
  pip: (
    <path d='M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5h-2V6H5v12h6v2H5a2 2 0 0 1-2-2V6Zm11 7h6a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Z' />
  ),
  list: (
    <path d='M4 6h2v2H4V6Zm4 0h12v2H8V6Zm-4 5h2v2H4v-2Zm4 0h12v2H8v-2Zm-4 5h2v2H4v-2Zm4 0h12v2H8v-2Z' />
  ),
  dm: (
    <path d='M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-7l-4 3v-3H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm3 4v2h6V9H7Zm0 3v2h9v-2H7Z' />
  ),
  gear: (
    <path d='M10.3 3h3.4l.5 2.4 1.6.9 2.3-.8 1.7 2.9-1.8 1.6v1.9l1.8 1.6-1.7 2.9-2.3-.8-1.6.9-.5 2.5h-3.4l-.5-2.4-1.6-.9-2.3.8-1.7-2.9 1.8-1.6v-1.9L4.2 8.4l1.7-2.9 2.3.8 1.6-.9.5-2.4ZM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z' />
  ),
  back: (
    <path d='M15.7 4.3a1 1 0 0 1 0 1.4L9.4 12l6.3 6.3a1 1 0 0 1-1.4 1.4l-7-7a1 1 0 0 1 0-1.4l7-7a1 1 0 0 1 1.4 0Z' />
  ),
  lock: (
    <path d='M7 10V8a5 5 0 0 1 10 0v2h1a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h1Zm2 0h6V8a3 3 0 0 0-6 0v2Z' />
  ),
  unlock: (
    <path d='M9 10h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h1V8a5 5 0 0 1 9.6-2l-1.8.8A3 3 0 0 0 9 8v2Z' />
  ),
  audio: (
    <path
      d='M5 9v6M9 7v10M13 10v4M17 6v12'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      fill='none'
    />
  ),
  cast: (
    <path d='M1 18v3h3c0-1.66-1.34-3-3-3Zm0-4v2a5 5 0 0 1 5 5h2c0-3.87-3.13-7-7-7Zm0-4v2a9 9 0 0 1 9 9h2c0-6.08-4.93-11-11-11Zm20-7H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2Z' />
  ),
} satisfies Record<string, React.ReactNode>;

export type PlayerIconName = keyof typeof ICONS;

export default function PlayerIcon({ name }: { name: PlayerIconName }) {
  return (
    <svg className='dp-i' viewBox='0 0 24 24' aria-hidden='true'>
      {ICONS[name]}
    </svg>
  );
}
