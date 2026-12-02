// `npm run dev`: build shared+api once, then run (1) tsc in watch mode, (2) the API with
// node --watch (PGlite + dev auth by default, auto-seeded when empty) and (3) the Vite dev server.
// Dependency-free replacement for `concurrently`.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const binOf = (from, pkg, rel) => join(dirname(createRequire(join(root, from)).resolve(`${pkg}/package.json`)), rel);
const tsc = binOf('package.json', 'typescript', 'bin/tsc');
const vite = binOf('apps/web/package.json', 'vite', 'bin/vite.js');

const env = {
  AUTH_MODE: 'dev',
  PGLITE_DATA_DIR: join(root, 'data/pglite'),
  STORAGE_LOCAL_DIR: join(root, 'data/uploads'),
  SEED_ON_EMPTY: 'true',
  PORT: '3001',
  WEB_PORT: '5173',
  ...process.env,
};
if (existsSync(join(root, '.env'))) process.loadEnvFile?.(join(root, '.env'));
Object.assign(env, process.env);
if (!env.DATABASE_URL) mkdirSync(env.PGLITE_DATA_DIR, { recursive: true });

console.log('› building shared + api …');
const build = spawnSync(process.execPath, [tsc, '-b', 'packages/shared', 'apps/api'], { cwd: root, stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);

const colors = { tsc: 33, api: 36, web: 35 };
const children = [];
function run(name, args, cwd) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = `\x1b[${colors[name]}m[${name}]\x1b[0m `;
  const pipe = (stream, out) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) out.write(prefix + l + '\n');
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => {
    console.log(`${prefix}exited (${code})`);
    shutdown(code ?? 0);
  });
  children.push(child);
}

let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 300);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

run('tsc', [tsc, '-b', '-w', '--preserveWatchOutput', 'packages/shared', 'apps/api'], root);
run('api', ['--watch', 'apps/api/dist/server.js'], root);
run('web', [vite, '--strictPort'], join(root, 'apps/web'));
console.log(`› web: http://localhost:${env.WEB_PORT}   api: http://localhost:${env.PORT}   (dev auth, ${env.DATABASE_URL ? 'Postgres' : 'PGlite at ' + env.PGLITE_DATA_DIR})`);
