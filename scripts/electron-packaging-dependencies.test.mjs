import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';

// Exercise each consumer's resolution. A top-level import could test a
// different version than the one pnpm installs for the packaging tool.
const require = createRequire(import.meta.url);
function via(parent, dependency) {
  const fromParent = createRequire(require.resolve(parent));
  return createRequire(fromParent.resolve(dependency));
}
const builder = via('electron-builder', 'app-builder-lib');
const installer = via(
  'electron-builder-squirrel-windows',
  'electron-winstaller'
);
const gyp = via('@electron/rebuild', 'node-gyp');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'exawatt-packaging-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('the installer reads package metadata from an Electron archive', async t => {
  const root = await fixture(t);
  const app = join(root, 'app');
  const archive = join(root, 'app.asar');
  await mkdir(app);
  const manifest = JSON.stringify({ name: 'fixture' });
  await writeFile(join(app, 'package.json'), manifest);
  await builder('@electron/asar').createPackage(app, archive);
  assert.equal(
    installer('@electron/asar').extractFile(archive, 'package.json').toString(),
    manifest
  );
});

test('node-gyp can stream and filter compressed headers from the builder', async t => {
  const root = await fixture(t);
  const file = join(root, 'headers.tar.gz');
  await writeFile(join(root, 'node.h'), 'header');
  await writeFile(join(root, 'other.txt'), 'ignored');
  await builder('tar').create(
    { cwd: root, file, gzip: true, portable: true, prefix: 'node' },
    ['node.h', 'other.txt']
  );
  // Cold native rebuilds download headers. A populated header cache and
  // node-gyp's local --tarball path both bypass the streaming consumer.
  const bytes = await readFile(file);
  const target = '22.18.0';
  const name = `node-v${target}-headers.tar.gz`;
  let hash = createHash('sha256').update(bytes).digest('hex');
  // On Windows node-gyp also fetches the matching import library.
  const lib = `win-${process.arch === 'ia32' ? 'x86' : process.arch}/node.lib`;
  const libHash = createHash('sha256').update('fixture').digest('hex');
  const server = createServer((request, response) => {
    if (request.url === `/v${target}/${name}`) return response.end(bytes);
    if (request.url === `/v${target}/${lib}`) return response.end('fixture');
    if (request.url === `/v${target}/SHASUMS256.txt`) {
      return response.end(`${hash}  ${name}\n${libHash}  ${lib}\n`);
    }
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const runner = gyp('node-gyp')();
  runner.devDir = root;
  runner.opts = {
    'dist-url': `http://127.0.0.1:${server.address().port}/`,
    noproxy: '127.0.0.1',
  };
  await runner.commands.install([target]);
  const cwd = join(root, target);
  assert.equal(await readFile(join(cwd, 'node.h'), 'utf8'), 'header');
  await assert.rejects(readFile(join(cwd, 'other.txt')), { code: 'ENOENT' });

  // A successful extraction must never bypass verification of the download.
  runner.devDir = join(root, 'bad-checksum');
  hash = '0'.repeat(hash.length);
  await assert.rejects(runner.commands.install([target]), /checksum/i);
  await assert.rejects(readFile(join(runner.devDir, target, 'node.h')), {
    code: 'ENOENT',
  });
});

test('installer cleanup only removes tracked literal paths, even after a rename', async t => {
  const dir = await fixture(t);
  const temp = installer('temp').track();
  for (const sync of [true, false]) {
    const tracked = temp.mkdirSync({ dir, prefix: 'stage-[a]-' });
    const moved = join(dir, basename(tracked).replace('[a]', 'a'));
    await rename(tracked, moved);
    await writeFile(join(moved, 'keep'), 'safe');
    const leftover = temp.mkdirSync({ dir });
    await writeFile(join(leftover, 'nested'), 'discard');
    if (sync) temp.cleanupSync();
    else await temp.cleanup();
    assert.equal(await readFile(join(moved, 'keep'), 'utf8'), 'safe');
    await assert.rejects(readFile(join(leftover, 'nested')), {
      code: 'ENOENT',
    });
  }
});
