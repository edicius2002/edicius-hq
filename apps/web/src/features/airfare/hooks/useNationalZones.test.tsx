import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { sharedQueryWrapper } from '@/test/queryWrapper';
import { useNationalZones } from './useNationalZones';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('reuses a nearby zone and evicts decoded files on a trip beyond the vertex budget', async () => {
  const coords = [-150, -50, 50, 150];
  const cells: number[][] = Array.from({ length: 36 * 72 }, () => []);
  const zones = coords.map((lon, i) => {
    cells[18 * 72 + (lon + 180) / 5] = [i];
    const file = { file: i + '.json', points: 65000 };
    return { name: 'Test ' + i, full: file, light: file };
  });
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const file = url.split('/').at(-1)!;
    requests.push(file);
    if (file === 'index.json') return Response.json({ cells, zones, step: 5 });
    const i = Number.parseInt(file, 10);
    return Response.json({
      type: 'Topology',
      objects: {
        countries: {
          type: 'GeometryCollection',
          geometries: [{ type: 'Polygon', properties: { name: zones[i].name }, arcs: [[0]] }],
        },
      },
      arcs: [
        [
          [0, 0],
          [0, 1],
          [1, 1],
          [0, 0],
        ],
      ],
    });
  });
  const wrapper = sharedQueryWrapper();
  const current = (i: number) => coords[i] + ',1,2,light';
  const { rerender, unmount } = renderHook((view: string | null) => useNationalZones(view), {
    wrapper,
    initialProps: null as string | null,
  });
  const loaded = (i: number) =>
    wrapper.client.getQueryData(['geography', 'national-zone', i + '.json']);
  expect(requests).toEqual([]);
  for (const i of [0, 1, 0, 2]) {
    rerender(current(i));
    await waitFor(() => expect(loaded(i)).toBeDefined());
    // Let the sampled view register a cache hit as the most recent use.
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  await waitFor(() => expect(loaded(1)).toBeUndefined());
  expect(loaded(0)).toBeDefined();
  expect(requests.filter((file) => file === '0.json')).toHaveLength(1);
  unmount();
  await waitFor(() => expect(loaded(2)).toBeUndefined());
});
