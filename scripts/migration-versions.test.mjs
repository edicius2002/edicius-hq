import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';

test('each database migration has a unique 14-digit version', () => {
  const seen = new Set();
  for (const name of readdirSync(new URL('../database/migrations/', import.meta.url))) {
    const version = /^(\d{14})_[a-z0-9_]+\.sql$/.exec(name)?.[1];
    assert.ok(version, name);
    assert.ok(!seen.has(version), `Duplicate migration version in ${name}`);
    seen.add(version);
  }
});
