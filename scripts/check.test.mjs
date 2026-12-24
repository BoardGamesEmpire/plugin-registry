import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const scripts = fileURLToPath(new URL('.', import.meta.url));
const backend = resolve(process.env.BGE_BACKEND_DIR ?? join(scripts, '../backend'));

/** Git with no configuration of the machine's, so no signing, hooks or identity apply. */
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_AUTHOR_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

let shared;
let artifact;
let root;

/** A copy of the checker in a new git repository with an empty plugin registry. */
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'registry-test-'));
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'registry', 'plugins'), { recursive: true });

  for (const name of await readdir(scripts)) {
    if (name.endsWith('.mjs') && !name.endsWith('.test.mjs')) {
      await copyFile(join(scripts, name), join(root, 'scripts', name));
    }
  }

  await writeFile(join(root, 'package.json'), '{ "type": "module" }');
  await writeFile(
    join(root, 'registry', 'manifest.json'),
    JSON.stringify({ registrySchemaVersion: 1, slug: 'bge-official', name: 'Test registry' }),
  );
  await git('init', '--quiet');
});

afterEach(() => rm(root, { recursive: true, force: true }));

/** One plugin artifact whose scan gives a warning and no error. */
before(async () => {
  shared = await mkdtemp(join(tmpdir(), 'registry-test-'));
  const library = (name) => import(pathToFileURL(join(backend, 'libs/plugin', name, 'dist/index.js')).href);
  const { buildPluginTarball } = await library('analysis');
  const { buildPluginManifest } = await library('manifest');
  const bytes = await buildPluginTarball([
    { name: 'demo-sink-1.2.0/package.json', content: JSON.stringify({ name: 'demo-sink', version: '1.2.0' }) },
    { name: 'demo-sink-1.2.0/manifest.json', content: JSON.stringify(buildPluginManifest({ bgeCompat: '>=0.0.0' })) },
    { name: 'demo-sink-1.2.0/dist/index.js', content: 'export default (name) => import(name);\n' },
  ]);
  artifact = { path: join(shared, 'demo-sink.tgz'), sha256: createHash('sha256').update(bytes).digest('hex') };
  await writeFile(artifact.path, bytes);
  // Stands in for the network in the checker's process: every link serves the artifact.
  await writeFile(
    join(shared, 'stub-fetch.mjs'),
    `import { readFile } from 'node:fs/promises';
globalThis.fetch = async () => new Response(await readFile(${JSON.stringify(artifact.path)}));\n`,
  );
});

after(() => rm(shared, { recursive: true, force: true }));

const git = async (...args) => (await run('git', args, { cwd: root, env: gitEnv })).stdout.trim();

/** Records the folder as it is under the branch `base`. */
const saveAsBase = async () => {
  await git('add', '--all');
  const tree = await git('write-tree');
  await git('update-ref', 'refs/heads/base', await git('commit-tree', tree, '-m', 'base'));
};

const entryOf = (overrides = {}) => ({
  slug: 'demo-sink',
  displayName: 'Demo',
  description: 'A demo plugin.',
  author: { name: 'Demo Author' },
  category: 'feedback-sink',
  releases: {
    stable: {
      version: '1.2.0',
      tarballUrl: 'https://artifacts.test/demo-sink.tgz',
      sha256: artifact.sha256,
    },
  },
  ...overrides,
});

const put = (name, value) =>
  writeFile(
    join(root, 'registry', 'plugins', `${name}.json`),
    typeof value === 'string' ? value : JSON.stringify(value),
  );

/** Runs the copied `check.mjs`. `GITHUB_ACTIONS` is set or unset here, since CI sets it itself. */
const check = async (args = ['--all'], { actions = false, stubbed = false } = {}) => {
  const { GITHUB_ACTIONS, ...env } = gitEnv;
  const preload = stubbed ? ['--import', pathToFileURL(join(shared, 'stub-fetch.mjs')).href] : [];
  const options = {
    env: { ...env, BGE_BACKEND_DIR: backend, ...(actions ? { GITHUB_ACTIONS: 'true' } : {}) },
  };

  try {
    const result = await run(process.execPath, [...preload, join(root, 'scripts', 'check.mjs'), ...args], options);

    return { code: 0, ...result };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
};

test('passes a clean plugin registry', async () => {
  const { code, stdout } = await check();

  assert.equal(code, 0, stdout);
  assert.equal(stdout, '0 entries, 0 releases checked\n');
});

test('exits 1 for a bad entry, and still reports the problem of another file', async () => {
  await put('nope', entryOf({ slug: 'nope', category: 'nope', releases: {} }));
  await put('broken', '{');
  const { code, stdout } = await check();

  assert.equal(code, 1, stdout);
  assert.match(stdout, /^error registry\/plugins\/nope\.json: category: /m);
  assert.match(stdout, /^error registry\/plugins\/broken\.json: is not JSON/m);
});

test('exits 1 for an entry that breaks only a rule', async () => {
  await put('nope', entryOf({ slug: 'nope', category: 'nope', releases: {} }));
  const { code, stdout } = await check();

  assert.equal(code, 1, stdout);
});

test('exits 1 for a file that is not JSON', async () => {
  await put('broken', '{');
  const { code, stdout } = await check();

  assert.equal(code, 1, stdout);
});

test('exits 0 for a warning alone', async () => {
  const entry = entryOf();
  entry.releases.stable.version = '1.2.0-beta.1';
  await put('demo-sink', entry);
  // The base lists the release, so nothing is downloaded.
  await writeFile(join(root, 'registry', 'index.json'), JSON.stringify({ plugins: [entry] }));
  await saveAsBase();
  const { code, stdout } = await check(['--base', 'base']);

  assert.equal(code, 0, stdout);
  assert.match(stdout, /^warning registry\/plugins\/demo-sink\.json: releases\.stable\.version: /m);
  assert.match(stdout, /^1 entry, 0 releases checked$/m);
});

test("names each release before checking it, and reports an artifact's warning without failing", async () => {
  await put('demo-sink', entryOf());
  const { code, stdout } = await check(['--all'], { stubbed: true });

  assert.equal(code, 0, stdout);
  const lines = stdout.split('\n');
  assert.equal(lines[0], 'checking registry/plugins/demo-sink.json releases.stable 1.2.0');
  assert.match(lines[1], /^warning registry\/plugins\/demo-sink\.json: releases\.stable: .*non-literal-import/);
  assert.equal(lines[2], '1 entry, 1 release checked');
});

test("exits 1 for an artifact's error alone", async () => {
  const entry = entryOf();
  entry.releases.stable.sha256 = 'c'.repeat(64);
  await put('demo-sink', entry);
  const { code, stdout } = await check(['--all'], { stubbed: true });

  assert.equal(code, 1, stdout);
  assert.match(stdout, /^error registry\/plugins\/demo-sink\.json: releases\.stable: the checksum/m);
});

// A release another entry merged since the maintainer last ran a full check is
// unchanged here, and still has to pass the new commit's rules.
test('checks every release when the backend commit differs from the base', async () => {
  const entry = entryOf();
  await put('demo-sink', entry);
  await writeFile(join(root, 'registry', 'index.json'), JSON.stringify({ plugins: [entry] }));
  await writeFile(join(root, 'backend-commit'), `${'a'.repeat(40)}\n`);
  await saveAsBase();
  const unmoved = await check(['--base', 'base'], { stubbed: true });
  await writeFile(join(root, 'backend-commit'), `${'b'.repeat(40)}\n`);
  const moved = await check(['--base', 'base'], { stubbed: true });

  assert.match(unmoved.stdout, /^1 entry, 0 releases checked$/m);
  assert.match(moved.stdout, /^1 entry, 1 release checked$/m);
});

test('exits 1 for a base ref that does not exist', async () => {
  const { code, stderr } = await check(['--base', 'nope']);

  assert.equal(code, 1);
  assert.match(stderr, /no git ref "nope"/);
});

test('adds annotations on GitHub, and none elsewhere', async () => {
  await put('broken', '{');
  const elsewhere = await check();
  const onGitHub = await check(['--all'], { actions: true });

  assert.doesNotMatch(elsewhere.stdout, /^::/m);
  assert.match(onGitHub.stdout, /^::error file=registry\/plugins\/broken\.json::is not JSON/m);
});
