/* global afterEach, beforeEach, describe, expect, it */

const {
  findUnsupportedHlsVideoCodec,
} = require('../src/lib/player/hls-config');

describe('findUnsupportedHlsVideoCodec', () => {
  let hadWindow;

  beforeEach(() => {
    hadWindow = typeof global.window !== 'undefined';
    if (!hadWindow) global.window = {};
    // 只认完整编码串，和真实浏览器的 isTypeSupported 一致：裸 "avc1" 返回 false
    global.window.MediaSource = {
      isTypeSupported: (mime) => /codecs="avc1\.[0-9a-f]{6}"/i.test(mime),
    };
  });

  afterEach(() => {
    delete global.window.MediaSource;
    if (!hadWindow) delete global.window;
  });

  it('does not flag hls.js codecSet short names such as "avc1,mp4a"', () => {
    const levels = [{ videoCodec: 'avc1.64001f', codecSet: 'avc1,mp4a' }];
    expect(findUnsupportedHlsVideoCodec(levels)).toBeNull();
  });

  it('reads the CODECS attribute', () => {
    const levels = [{ attrs: { CODECS: 'mp4a.40.2,avc1.64001f' } }];
    expect(findUnsupportedHlsVideoCodec(levels)).toBeNull();
  });

  it('reports a full codec string the browser cannot decode', () => {
    const levels = [{ videoCodec: 'hvc1.1.6.L93.B0', codecSet: 'hvc1,mp4a' }];
    expect(findUnsupportedHlsVideoCodec(levels)).toBe('hvc1.1.6.L93.B0');
  });
});
