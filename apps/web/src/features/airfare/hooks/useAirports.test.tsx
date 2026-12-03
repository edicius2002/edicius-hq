import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

const fares = vi.hoisted(() => ({ fetchAirports: vi.fn() }));
vi.mock('@/shared/api/fares', () => fares);

import { sharedQueryWrapper } from '@/test/queryWrapper';
import { useAirports } from './useAirports';

const LIM = {
  code: 'LIM',
  name: 'Lima',
  city: 'Lima',
  country: 'PE',
  latitude: -12,
  longitude: -77,
};
const SCL = {
  code: 'SCL',
  name: 'Santiago',
  city: 'Santiago',
  country: 'CL',
  latitude: -33,
  longitude: -70,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
}

describe('useAirports', () => {
  it('recovers the map after a failed read and stops polling after success', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    fares.fetchAirports
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ airports: [LIM] });
    const wrapper = sharedQueryWrapper();
    const { result, unmount } = renderHook(() => useAirports(['LIM']), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(result.current.isError).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(500));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(result.current.data?.get('LIM')).toEqual(LIM);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(fares.fetchAirports).toHaveBeenCalledTimes(2);
    unmount();
    wrapper.client.clear();
  });

  it('keeps the airports it has while a new set of stop codes loads', async () => {
    // Every arc is drawn from this map. When the month's stops arrive the codes
    // change, and a map that went empty meanwhile erased every arc for a beat.
    const withStop = deferred<{ airports: (typeof LIM)[] }>();
    fares.fetchAirports
      .mockResolvedValueOnce({ airports: [LIM] })
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(withStop.promise);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    const { result, rerender } = renderHook(({ codes }) => useAirports(codes), {
      wrapper,
      initialProps: { codes: [] as string[] },
    });
    await waitFor(() => expect(result.current.data?.has('LIM')).toBe(true));

    rerender({ codes: ['SCL'] });
    expect(result.current.data?.has('LIM')).toBe(true);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.loading).toBe(true);
    expect(result.current.data?.get('LIM')).toEqual(LIM);
    withStop.resolve({ airports: [LIM, SCL] });
    await waitFor(() => expect(result.current.data?.has('SCL')).toBe(true));
  });
});
