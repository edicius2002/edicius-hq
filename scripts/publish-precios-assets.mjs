import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const [checkout, ref] = process.argv.slice(2);
if (!checkout || !ref)
  throw new Error('Usage: node scripts/publish-precios-assets.mjs <catalog-checkout> <commit>');
const repo = fileURLToPath(new URL('../', import.meta.url));
const web = path.join(repo, 'apps/web');
const revision = execFileSync(
  'git',
  ['-C', checkout, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}'],
  { encoding: 'utf8' },
).trim();
const source = (name) =>
  execFileSync('git', ['-C', checkout, 'show', revision + ':src/precios_pe/web/static/' + name], {
    encoding: 'utf8',
  });
const digest = (content) => createHash('sha256').update(content).digest('hex');
const input = await mkdtemp(path.join(tmpdir(), 'precios-assets-'));
try {
  // Build only the two browser resources. No runtime data or catalog HTML goes into public/.
  await writeFile(path.join(input, 'entry.js'), "import './app.css';\n" + source('app.js'));
  await writeFile(path.join(input, 'app.css'), source('app.css'));
  await build({
    configFile: false,
    root: input,
    publicDir: false,
    envDir: false,
    build: {
      target: 'es2022',
      minify: true,
      sourcemap: false,
      license: false,
      lib: {
        entry: path.join(input, 'entry.js'),
        name: 'PreciosPE',
        formats: ['iife'],
        fileName: () => 'app.js',
        cssFileName: 'app',
      },
    },
  });
  const shell = source('index.html')
    .replace('href="/static/app.css"', 'href="/api/precios?path=/api/hq-ui/app.css"')
    .replace(
      'src="/static/app.js"',
      'data-relay="/api/precios" src="/api/precios?path=/api/hq-ui/app.js"',
    );
  if (
    !shell.includes('id="inicio-publicado" data-json=""') ||
    !shell.includes('data-relay="/api/precios" src=') ||
    !shell.includes('href="/api/precios?path=/api/hq-ui/app.css"')
  )
    throw new Error('Review the catalog shell contract before publishing.');
  const manifest = { revision, shellSha256: digest(shell) };
  const folder = path.join(web, 'public/precios-assets');
  await mkdir(folder, { recursive: true });
  for (const ext of ['css', 'js']) {
    const bytes = await readFile(path.join(input, 'dist', 'app.' + ext));
    const name = 'app.' + digest(bytes).slice(0, 20) + '.' + ext;
    await writeFile(path.join(folder, name), bytes);
    manifest[ext] = '/precios-assets/' + name;
  }
  await writeFile(path.join(web, 'precios-assets.json'), JSON.stringify(manifest, null, 2) + '\n');
} finally {
  await rm(input, { recursive: true, force: true });
}
