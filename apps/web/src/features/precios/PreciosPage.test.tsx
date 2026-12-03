import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { PreciosPage } from './PreciosPage';

afterEach(() => vi.useRealTimers());

function mountFrame() {
  vi.useFakeTimers();
  const view = render(<PreciosPage />);
  const frame = screen.getByTitle('Precios PE');
  const doc = document.implementation.createHTMLDocument();
  let paint: FrameRequestCallback | undefined;
  const cancel = vi.fn();
  Object.defineProperty(doc, 'defaultView', {
    value: {
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        paint = callback;
        return 7;
      },
      cancelAnimationFrame: cancel,
    },
  });
  Object.defineProperty(frame, 'contentDocument', { configurable: true, value: doc });
  return { frame, doc, paint: () => act(() => paint?.(0)), cancel, ...view };
}

it('keeps the loading indicator during navigation and reveals the shell before iframe load', () => {
  const { frame, doc, paint } = mountFrame();
  const status = screen.getByRole('status', { name: 'Loading Precios PE' });
  expect(frame).not.toBeVisible();
  fireEvent.load(frame); // The initial about:blank document can report load.
  act(() => vi.advanceTimersByTime(100));
  expect(status).toBeInTheDocument();
  Object.defineProperty(doc, 'URL', { value: 'https://hq.test/api/precios?path=/' });
  doc.body.innerHTML = '<header>Prices</header><main>Catalog</main>';
  act(() => vi.advanceTimersByTime(50));
  expect(status).toBeInTheDocument();
  paint();
  expect(frame).toBeVisible();
  expect(screen.queryByRole('status')).toBeNull();
});

it('exposes a browser error document and cancels pending work when leaving the route', () => {
  const { frame } = mountFrame();
  Object.defineProperty(frame, 'contentDocument', { value: null });
  fireEvent.load(frame);
  expect(screen.queryByRole('status')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels the pending child paint when navigating away', () => {
  const { doc, unmount, cancel } = mountFrame();
  Object.defineProperty(doc, 'URL', { value: 'https://hq.test/api/precios?path=/' });
  doc.body.innerHTML = '<pre>{"error":"Price service unavailable"}</pre>';
  act(() => vi.advanceTimersByTime(50));
  unmount();
  expect(cancel).toHaveBeenCalledWith(7);
});
