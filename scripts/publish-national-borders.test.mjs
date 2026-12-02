import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { geoArea } from 'd3-geo';
import { feature } from 'topojson-client';
import { publishNationalBorders } from './publish-national-borders.mjs';

test('publishes lossless close-ups and preserves island and hole winding at intermediate zoom', (t) => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = resolve(tmpdir());
  const dir = mkdtempSync(join(tempRoot, 'national-zone-test-'));
  t.after(() => {
    assert.equal(dirname(resolve(dir)), tempRoot);
    rmSync(dir, { recursive: true, force: true });
  });
  publishNationalBorders(root, dir);
  const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
  const index = read(join(dir, 'index.json'));
  const source = read(join(root, 'node_modules/world-atlas/countries-10m.json'));
  assert.equal(index.zones.length, source.objects.countries.geometries.length);
  const polygons = (g) => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates);
  const inverted = (ring) => geoArea({ type: 'Polygon', coordinates: [ring] }) > 2 * Math.PI;
  for (const [id, zone] of index.zones.entries()) {
    const original = feature(source, source.objects.countries.geometries[id]).geometry;
    for (const level of ['light', 'full']) {
      const asset = read(join(dir, zone[level].file));
      const [country] = feature(asset, asset.objects.countries).features;
      assert.equal(country.properties.name, zone.name);
      if (level === 'full') assert.deepEqual(country.geometry, original);
      const rings = polygons(country.geometry).flat();
      assert.deepEqual(rings.map(inverted), polygons(original).flat().map(inverted), zone.name);
      assert.equal(
        zone[level].points,
        rings.reduce((n, ring) => n + ring.length, 0),
      );
    }
  }
  const cell = (lng, lat) =>
    index.cells[
      Math.floor((lat + 90) / index.step) * (360 / index.step) +
        Math.floor((lng + 180) / index.step)
    ].map((id) => index.zones[id].name);
  assert.ok(cell(-76, -16.5).includes('Peru'));
  assert.ok(!cell(-76, -16.5).includes('Fiji'));
  assert.ok(!cell(-76, -16.5).includes('Maldives'));
  assert.ok(cell(179.9, -16.5).includes('Fiji'));
});
