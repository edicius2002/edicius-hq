import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publishGeography } from './publish-geography.mjs';

test('reuses complete geography assets and repairs stale or missing files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'geography-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'services/api/app/data/subdivisions');
  const scripts = join(root, 'scripts');
  const atlas = join(root, 'node_modules/world-atlas');
  for (const dir of [source, scripts, atlas]) mkdirSync(dir, { recursive: true });
  for (const name of ['publish-geography.mjs', 'publish-national-borders.mjs']) {
    cpSync(new URL(name, import.meta.url), join(scripts, name));
  }
  writeFileSync(join(root, 'package-lock.json'), '{}');
  for (let id = 0; id < 167; id++) {
    writeFileSync(join(source, `${String(id).padStart(3, '0')}.json`), '[]');
  }
  writeFileSync(
    join(atlas, 'countries-10m.json'),
    JSON.stringify({
      type: 'Topology',
      transform: { scale: [1, 1], translate: [0, 0] },
      arcs: [
        [
          [0, 0],
          [0, 1],
          [1, 0],
          [-1, -1],
        ],
      ],
      objects: {
        countries: {
          type: 'GeometryCollection',
          geometries: [{ type: 'Polygon', properties: { name: 'Test' }, arcs: [[0]] }],
        },
      },
    }),
  );

  publishGeography(root);
  const destination = join(root, 'apps/web/public/geography');
  const subdivision = join(destination, 'subdivisions/001.json');
  const index = join(destination, 'national/index.json');
  const zone = JSON.parse(readFileSync(index, 'utf8')).zones[0];
  const chunk = join(destination, 'national', zone.full.file);
  const expected = readFileSync(chunk);
  const marker = new Date('2001-01-01T00:00:00Z');
  utimesSync(index, marker, marker);
  publishGeography(root);
  assert.equal(statSync(index).mtimeMs, marker.getTime());

  writeFileSync(join(source, '001.json'), '{}');
  publishGeography(root);
  assert.equal(readFileSync(subdivision, 'utf8'), '{}');

  writeFileSync(subdivision, '[]'); // Same length as the correct asset.
  publishGeography(root);
  assert.equal(readFileSync(subdivision, 'utf8'), '{}');

  unlinkSync(chunk);
  const obsolete = join(destination, 'national/old.json');
  writeFileSync(obsolete, '[]');
  publishGeography(root);
  assert.deepEqual(readFileSync(chunk), expected);
  assert.equal(existsSync(obsolete), false);
});
