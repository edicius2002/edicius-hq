#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { options, help, watch } from './hq/cli.mjs';

function envFile(name) {
  try {
    return parseEnv(readFileSync(new URL('../' + name, import.meta.url), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Cannot read ' + name, { cause: error });
  }
}

try {
  const config = options(process.argv.slice(2), {
    ...envFile('.env'),
    ...envFile('.env.local'),
    ...process.env,
  });
  if (!config) console.log(help);
  else process.exitCode = await watch(config);
} catch (error) {
  console.error(
    error.code?.startsWith('ERR_PARSE_ARGS') ? 'Invalid arguments. Run hq --help.' : error.message,
  );
  process.exitCode = 2;
}
