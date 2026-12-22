import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
execFileSync(
  process.execPath,
  [
    tsc,
    '-p',
    'tsconfig.api.json',
    '--noEmit',
    'false',
    '--noEmitOnError',
    '--rootDir',
    '.',
    '--outDir',
    'ops/pi/gateway/dist',
    '--resolveJsonModule',
  ],
  { cwd: new URL('../../../', import.meta.url), stdio: 'inherit' },
);
