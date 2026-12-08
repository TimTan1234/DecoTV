/* global afterEach, beforeEach, describe, expect, it, jest */

const {
  createAdFilterLoader,
  findUnsupportedHlsVideoCodec,
  getHlsBufferConfig,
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

describe('getHlsBufferConfig', () => {
  const setViewport = ({ coarse, width }) => {
    window.matchMedia = (query) => ({
      matches: coarse && query.includes('pointer: coarse'),
    });
    Object.defineProperty(window, 'innerWidth', {
      value: width,
      configurable: true,
    });
  };

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    localStorage.clear();
    delete window.matchMedia;
  });

  it('uses the larger desktop defaults', () => {
    setViewport({ coarse: false, width: 1440 });
    expect(getHlsBufferConfig()).toEqual({
      maxBufferLength: 120,
      maxMaxBufferLength: 180,
      maxBufferSize: 150 * 1000 * 1000,
      backBufferLength: 30,
    });
  });

  it('uses mobile defaults for coarse pointers or narrow screens', () => {
    const mobile = {
      maxBufferLength: 60,
      maxMaxBufferLength: 90,
      maxBufferSize: 60 * 1000 * 1000,
      backBufferLength: 15,
    };
    setViewport({ coarse: true, width: 1440 });
    expect(getHlsBufferConfig()).toEqual(mobile);
    setViewport({ coarse: false, width: 390 });
    expect(getHlsBufferConfig()).toEqual(mobile);
  });

  it('keeps a tier the user picked in settings', () => {
    setViewport({ coarse: false, width: 1440 });
    localStorage.setItem('playerBufferMode', 'enhanced');
    expect(getHlsBufferConfig().maxBufferLength).toBe(45);
    localStorage.setItem('playerBufferMode', 'max');
    expect(getHlsBufferConfig().maxBufferLength).toBe(90);
    localStorage.setItem('playerBufferMode', 'standard');
    expect(getHlsBufferConfig().maxBufferLength).toBe(30);
  });
});

describe('createAdFilterLoader (direct manifest)', () => {
  const PLAYLIST = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:10',
    '#EXTINF:10.0,',
    'a.ts',
    '#EXTINF:10.0,',
    'https://vip.ffzyad.com/ad.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  // 假的 hls.js 默认 loader：按 outcome 回调
  const makeLoader = (outcome, hooks, enabled = true) => {
    const calls = [];
    class FakeLoader {
      load(context, config, callbacks) {
        calls.push({ context, config });
        if (outcome.type === 'success') {
          callbacks.onSuccess(
            { url: context.url, data: outcome.data },
            {},
            context,
            null,
          );
        } else if (outcome.type === 'error') {
          callbacks.onError({ code: 0, text: 'cors' }, context, null, {});
        } else {
          callbacks.onTimeout({}, context, null);
        }
      }
    }
    const Loader = createAdFilterLoader(
      { DefaultConfig: { loader: FakeLoader } },
      () => enabled,
      hooks,
    );
    return { loader: new Loader({}), calls };
  };
  const callbacks = () => ({
    onSuccess: jest.fn(),
    onError: jest.fn(),
    onTimeout: jest.fn(),
  });
  const hooks = (active = true) => ({
    isDirectActive: () => active,
    onDirectFailure: jest.fn(),
  });
  const level = { type: 'level', url: 'https://cdn.example.com/m/index.m3u8' };

  it('filters ads in the browser and passes the result to hls.js', () => {
    const cb = callbacks();
    const h = hooks();
    makeLoader({ type: 'success', data: PLAYLIST }, h).loader.load(
      level,
      { loadPolicy: {} },
      cb,
    );
    expect(cb.onSuccess).toHaveBeenCalledTimes(1);
    const data = cb.onSuccess.mock.calls[0][0].data;
    expect(data).not.toContain('ffzyad');
    expect(data).toContain('https://cdn.example.com/m/a.ts');
    expect(h.onDirectFailure).not.toHaveBeenCalled();
  });

  it('skips filtering when the user turned ad blocking off', () => {
    const cb = callbacks();
    makeLoader({ type: 'success', data: PLAYLIST }, hooks(), false).loader.load(
      level,
      { loadPolicy: {} },
      cb,
    );
    expect(cb.onSuccess.mock.calls[0][0].data).toBe(PLAYLIST);
  });

  it('on error, timeout or non-m3u8 body asks for the proxy and never reports an hls.js error', () => {
    for (const outcome of [
      { type: 'error' },
      { type: 'timeout' },
      { type: 'success', data: '<html>blocked</html>' },
    ]) {
      const cb = callbacks();
      const h = hooks();
      makeLoader(outcome, h).loader.load(level, { loadPolicy: {} }, cb);
      expect(h.onDirectFailure).toHaveBeenCalledTimes(1);
      expect(cb.onError).not.toHaveBeenCalled();
      expect(cb.onTimeout).not.toHaveBeenCalled();
      expect(cb.onSuccess).not.toHaveBeenCalled();
    }
  });

  it('shortens the direct manifest timeout and leaves fragments and proxy loads alone', () => {
    const cb = callbacks();
    const direct = makeLoader({ type: 'success', data: PLAYLIST }, hooks());
    direct.loader.load(
      level,
      { loadPolicy: { maxTimeToFirstByteMs: 10000 } },
      cb,
    );
    expect(direct.calls[0].config.loadPolicy.maxTimeToFirstByteMs).toBe(6000);

    // 分片请求不碰
    const frag = makeLoader({ type: 'error' }, hooks());
    const fragCb = callbacks();
    frag.loader.load({ type: 'fragment', url: 'x.ts' }, {}, fragCb);
    expect(fragCb.onError).toHaveBeenCalledTimes(1);

    // 非直连（代理地址或普通地址）：原样放行，既不过滤也不回退
    const h = hooks(false);
    const proxied = makeLoader({ type: 'success', data: PLAYLIST }, h);
    const proxyCb = callbacks();
    proxied.loader.load(level, { loadPolicy: {} }, proxyCb);
    expect(proxyCb.onSuccess.mock.calls[0][0].data).toBe(PLAYLIST);
    const failing = makeLoader({ type: 'error' }, h);
    const failCb = callbacks();
    failing.loader.load(level, { loadPolicy: {} }, failCb);
    expect(failCb.onError).toHaveBeenCalledTimes(1);
    expect(h.onDirectFailure).not.toHaveBeenCalled();
  });
});
