/* global afterEach, beforeEach, describe, expect, it, jest */

const React = require('react');
const { act, fireEvent, render } = require('@testing-library/react');
const ExternalImage = require('../src/components/ExternalImage').default;
const { CANDIDATE_TIMEOUT_MS } = require('../src/components/ExternalImage');

const URL_ = 'https://a.example.com/p.jpg';

describe('ExternalImage candidate timeout', () => {
  let observers;
  beforeEach(() => {
    jest.useFakeTimers();
    observers = [];
    global.IntersectionObserver = class {
      constructor(cb) {
        this.cb = cb;
        this.disconnect = jest.fn();
        observers.push(this);
      }
      observe() {}
    };
  });
  afterEach(() => {
    jest.useRealTimers();
    delete global.IntersectionObserver;
  });

  const renderImage = (props = {}) =>
    render(
      React.createElement(ExternalImage, {
        src: URL_,
        alt: 'x',
        width: 10,
        height: 10,
        ...props,
      }),
    );
  const src = (utils) =>
    utils.container.querySelector('img').getAttribute('src');
  const enterViewport = () =>
    act(() =>
      observers
        .filter((o) => !o.disconnect.mock.calls.length)
        .forEach((o) => o.cb([{ isIntersecting: true }])),
    );

  it('does not time out an off-screen lazy image', () => {
    const utils = renderImage();
    const first = src(utils);
    act(() => jest.advanceTimersByTime(CANDIDATE_TIMEOUT_MS * 5));
    expect(src(utils)).toBe(first);
  });

  it('moves to the next candidate 8s after the image enters the viewport, then to the placeholder', () => {
    const onFallback = jest.fn();
    const utils = renderImage({ onFallback });
    const first = src(utils);
    expect(first).toContain('/api/image-proxy');
    enterViewport();
    act(() => jest.advanceTimersByTime(CANDIDATE_TIMEOUT_MS - 1));
    expect(src(utils)).toBe(first);
    act(() => jest.advanceTimersByTime(1));
    expect(src(utils)).toContain('wsrv.nl');
    enterViewport();
    act(() => jest.advanceTimersByTime(CANDIDATE_TIMEOUT_MS));
    expect(src(utils)).toBe(URL_);
    enterViewport();
    act(() => jest.advanceTimersByTime(CANDIDATE_TIMEOUT_MS));
    expect(src(utils)).toContain('poster-fallback');
    expect(onFallback).toHaveBeenCalled();
  });

  it('a load clears the timer', async () => {
    const utils = renderImage({ loading: 'eager' });
    const first = src(utils);
    await act(async () => {
      fireEvent.load(utils.container.querySelector('img'));
    });
    act(() => jest.advanceTimersByTime(CANDIDATE_TIMEOUT_MS * 2));
    expect(src(utils)).toBe(first);
  });

  it('clears the timer on unmount', () => {
    const utils = renderImage({ loading: 'eager' });
    utils.unmount();
    expect(jest.getTimerCount()).toBe(0);
  });
});
