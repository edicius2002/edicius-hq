import { hash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishNationalBorders } from './publish-national-borders.mjs';

// Vite serves the reference geography directly in development and production.
// The subdivision index records each country's byte count for the map's fetch budget.
function jsonFiles(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort();
}

// Include paths as well as bytes so a rename, same-size edit or partial restore
// invalidates the cache even on filesystems that preserve timestamps.
function hashesOfFiles(base, files) {
  return files.map((path) => [path, hash('sha256', readFileSync(join(base, path)))]);
}

function fingerprint(entries) {
  return hash('sha256', JSON.stringify(entries.sort()));
}

function outputFingerprint(destination) {
  const paths = [];
  for (const kind of ['national', 'subdivisions']) {
    const dir = join(destination, kind);
    if (!existsSync(dir)) return '';
    for (const name of jsonFiles(dir)) paths.push(`${kind}/${name}`);
  }
  return fingerprint(hashesOfFiles(destination, paths));
}

export function publishGeography(root) {
  const source = 'services/api/app/data/subdivisions';
  const destination = join(root, 'apps/web/public/geography');
  const subdivisions = join(destination, 'subdivisions');
  const files = jsonFiles(join(root, source));
  const invalid = files.filter((name) => !/^\d{3}\.json$/.test(name));
  if (invalid.length) throw new Error(`Unexpected subdivision files: ${invalid.join(', ')}`);
  if (files.length !== 167)
    throw new Error(`Expected 167 subdivision files, found ${files.length}.`);

  const sourceHashes = hashesOfFiles(join(root, source), files);
  const generatorHashes = hashesOfFiles(root, [
    'scripts/publish-geography.mjs',
    'scripts/publish-national-borders.mjs',
    'package-lock.json',
    'node_modules/world-atlas/countries-10m.json',
  ]);
  const inputs = fingerprint([...generatorHashes, ...sourceHashes]);
  const cache = join(root, 'node_modules/.cache/geography.sha256');
  if (existsSync(cache)) {
    const [previousInputs, previousOutputs] = readFileSync(cache, 'utf8').split('\n');
    if (
      previousInputs === inputs &&
      previousOutputs &&
      previousOutputs === outputFingerprint(destination)
    ) {
      console.log('Geography assets are current.');
      return;
    }
  }

  mkdirSync(subdivisions, { recursive: true });
  const countries = {};
  for (const name of files) {
    const path = join(root, source, name);
    copyFileSync(path, join(subdivisions, name));
    countries[name.slice(0, 3)] = statSync(path).size;
  }
  const index = JSON.stringify({ countries });
  writeFileSync(join(subdivisions, 'index.json'), index);
  const current = new Set([...files, 'index.json']);
  for (const name of jsonFiles(subdivisions)) {
    if (!current.has(name)) rmSync(join(subdivisions, name), { force: true });
  }
  console.log(`Published ${files.length} subdivision files to apps/web/public/geography.`);
  const national = publishNationalBorders(root, join(destination, 'national'));
  // The publisher already hashed each national border to name its file. Use
  // those hashes on a fresh build so only cache hits need to reread the assets.
  const outputs = fingerprint([
    ...[...national].map(([name, digest]) => [`national/${name}`, digest]),
    ...sourceHashes.map(([name, digest]) => [`subdivisions/${name}`, digest]),
    ['subdivisions/index.json', hash('sha256', index)],
  ]);
  mkdirSync(dirname(cache), { recursive: true });
  writeFileSync(cache, `${inputs}\n${outputs}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  publishGeography(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
