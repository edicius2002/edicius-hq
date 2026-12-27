import { afterEach, expect, it, vi } from 'vitest';
import { observePage } from './pageMetrics';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function start() {
  vi.useFakeTimers();
  vi.stubGlobal('performance', {
    now: () => 220,
    getEntriesByType: () => [{ responseStart: 87 }],
    getEntriesByName: () => [{ startTime: 115 }],
  });
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  return vi.fn();
}

it('records the initial frame, refreshes the same view and stops on navigation', () => {
  const send = start();
  const view = observePage('dashboard', 0, false, send);
  vi.advanceTimersByTime(20);
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      p_page: 'dashboard',
      p_frame: 220,
      p_ttfb: 87,
      p_fcp: 115,
      p_seq: 1,
      p_visible: true,
    }),
  );
  window.dispatchEvent(new ErrorEvent('error', { message: 'private detail' }));
  vi.advanceTimersByTime(30000);
  expect(send.mock.calls[1][0]).toMatchObject({
    p_view: send.mock.calls[0][0].p_view,
    p_seq: 2,
    p_errors: 1,
  });
  expect(JSON.stringify(send.mock.calls)).not.toContain('private detail');
  view?.stop();
  vi.advanceTimersByTime(60000);
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2][0].p_visible).toBe(false);
});

it('drops unknown routes and StrictMode cleanup and separates SPA timings', () => {
  const send = start();
  expect(observePage('finance?secret', 0, false, send)).toBeUndefined();
  observePage('finance', 0, false, send)?.stop();
  const view = observePage('seace/recent', 170, false, send);
  vi.advanceTimersByTime(20);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatchObject({ p_frame: 50, p_ttfb: null, p_fcp: null });
  view?.stop();
});

it('counts a failed route without reporting a successful frame', () => {
  const send = start();
  const view = observePage('finance', 100, true, send);
  vi.advanceTimersByTime(20);
  expect(send.mock.calls[0][0]).toMatchObject({ p_errors: 1, p_frame: null });
  view?.stop();
});
