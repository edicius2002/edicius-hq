import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

import type { Database } from '@/shared/data/database.types';
import pages from './pages.json';

type Sample = Database['public']['Functions']['record_hq_view']['Args'];
let currentPath = typeof window === 'undefined' ? '' : window.location.pathname;
let started = 0;

export function markRouteStart(path: string) {
  if (currentPath === path) return;
  // Keep the document timing for the root redirect.
  if (currentPath !== '/' && currentPath !== '/seace') started = performance.now();
  currentPath = path;
}

async function record(sample: Sample) {
  try {
    const { dataApi } = await import('@/shared/data/client');
    await dataApi.rpc('record_hq_view', sample).abortSignal(AbortSignal.timeout(8000));
  } catch {
    // Metrics must never block navigation or report their own failures.
  }
}

export function observePage(
  page: string,
  start: number,
  failed: boolean,
  send: (sample: Sample) => void,
) {
  if (!pages.includes(page) || !globalThis.crypto?.randomUUID) return;
  const id = crypto.randomUUID();
  const initial = start === 0;
  const navigation = performance.getEntriesByType('navigation')[0] as
    PerformanceNavigationTiming | undefined;
  let frame: number | null = null;
  let errors = Number(failed);
  let requests = 0;
  let bytes = 0;
  let seq = 0;
  const report = (visible: boolean) => {
    const paint = initial ? performance.getEntriesByName('first-contentful-paint')[0] : undefined;
    send({
      p_view: id,
      p_page: page,
      p_seq: ++seq,
      p_visible: visible,
      p_frame: frame,
      p_ttfb: initial && navigation ? Math.round(navigation.responseStart) : null,
      p_fcp: paint ? Math.round(paint.startTime) : null,
      p_requests: requests,
      p_bytes: bytes,
      p_errors: errors,
    });
  };
  const onError = () => {
    errors++;
  };
  const onVisibility = () => report(!document.hidden);
  const hide = () => report(false);
  // Ignore the reporting RPC itself. No resource names or error details leave the page.
  let observer: PerformanceObserver | undefined;
  if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes('resource')) {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
        if (entry.startTime < start || entry.name.includes('/rpc/record_hq_view')) continue;
        requests++;
        bytes += entry.transferSize || 0;
      }
    });
    observer.observe({ type: 'resource', buffered: true });
  }
  const raf = requestAnimationFrame(() => {
    if (!document.hidden && !failed) frame = Math.round(performance.now() - start);
    onVisibility();
  });
  const heartbeat = window.setInterval(() => {
    if (!document.hidden) report(true);
  }, 30000);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', hide);
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onError);
  return {
    onError,
    stop() {
      cancelAnimationFrame(raf);
      clearInterval(heartbeat);
      observer?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onError);
      // StrictMode mounts twice in development before the first animation frame.
      if (seq) hide();
    },
  };
}

export function PageMetrics({ failed = false }: { failed?: boolean }) {
  const page = useLocation().pathname.replace(/^\/|\/$/g, '');
  const client = useQueryClient();
  useEffect(() => {
    const view = observePage(page, started, failed, (sample) => void record(sample));
    if (!view) return;
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'error') view.onError();
    });
    return () => {
      unsubscribe();
      view.stop();
    };
  }, [client, page, failed]);
  return null;
}
