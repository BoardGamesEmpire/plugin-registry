import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { formatProblem, readRegistry, renderIndex } from './build-index.mjs';

const run = promisify(execFile);
const manifest = { registrySchemaVersion: 1, slug: 'bge-official', name: 'Test registry' };

let root;
let registry;

const put = (name, value) =>
  writeFile(join(registry, 'plugins', name), typeof value === 'string' ? value : JSON.stringify(value));

const read = () => readRegistry(registry);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'registry-test-'));
  registry = join(root, 'registry');
  await mkdir(join(registry, 'plugins'), { recursive: true });
  await writeFile(join(registry, 'manifest.json'), JSON.stringify(manifest));
  await put('.gitkeep', '');
});

afterEach(() => rm(root, { recursive: true, force: true }));

test("renders the registry manifest's fields, then plugins sorted by slug, whatever order the files are read in", () => {
  const files = ['zeta', 'Beta', 'alpha', 'alpha-2'].map((slug) => ({
    file: `registry/plugins/${slug}.json`,
    name: slug,
    entry: { slug },
  }));

  const rendered = JSON.parse(renderIndex(manifest, files));

  assert.deepEqual(Object.keys(rendered), ['registrySchemaVersion', 'slug', 'name', 'plugins']);
  // By code unit, so the order never depends on a machine's locale.
  assert.deepEqual(
    rendered.plugins.map((plugin) => plugin.slug),
    ['Beta', 'alpha', 'alpha-2', 'zeta'],
  );
  assert.equal(renderIndex(manifest, files.toReversed()), renderIndex(manifest, files));
});

test('renders an empty list for a plugin registry with no entries', async () => {
  const { files, problems } = await read();

  assert.deepEqual(problems, []);
  assert.deepEqual(JSON.parse(renderIndex(manifest, files)).plugins, []);
});

test('gives the same text for the same entries', async () => {
  await put('demo.json', { slug: 'demo' });
  const first = await read();
  const second = await read();

  assert.equal(renderIndex(first.manifest, first.files), renderIndex(second.manifest, second.files));
  // No time or date is added, and the layout is fixed.
  assert.equal(
    renderIndex(manifest, first.files),
    `${JSON.stringify({ ...manifest, plugins: [{ slug: 'demo' }] }, null, 2)}\n`,
  );
});

test('reports a file that is not JSON, one that holds a list, a symbolic link and a file that is not .json, and still reads the others', async () => {
  await put('broken.json', '{ "slug": ');
  await put('list.json', [{ slug: 'list' }]);
  await put('notes.txt', 'hello');
  await put('good.json', { slug: 'good' });
  await writeFile(join(root, 'outside.json'), JSON.stringify({ slug: 'linked' }));
  await symlink(join(root, 'outside.json'), join(registry, 'plugins', 'linked.json'));

  const { files, problems } = await read();

  assert.deepEqual(
    files.map((file) => [file.file, file.name, file.entry.slug]),
    [['registry/plugins/good.json', 'good', 'good']],
  );
  assert.deepEqual(
    problems.map((problem) => problem.file),
    ['broken', 'linked', 'list', 'notes'].map(
      (name) => `registry/plugins/${name}.${name === 'notes' ? 'txt' : 'json'}`,
    ),
  );
  assert.match(problems[0].message, /not JSON/);
  assert.match(problems[1].message, /symbolic link/);
  assert.match(problems[2].message, /one JSON object/);
  assert.match(problems[3].message, /\.json/);
});

test('reports a file nested too deeply to write out again, and still reads the others', async () => {
  await put('deep.json', `{"slug":"deep","extra":${'['.repeat(30_000)}${']'.repeat(30_000)}}`);
  await put('good.json', { slug: 'good' });

  const { files, problems } = await read();

  assert.deepEqual(
    files.map((file) => file.name),
    ['good'],
  );
  assert.equal(problems.length, 1);
  assert.equal(problems[0].file, 'registry/plugins/deep.json');
  assert.match(problems[0].message, /nested/);
});

test('refuses an entry file over 64 KiB before parsing it, and still reads the others', async () => {
  const atTheLimit = JSON.stringify({ slug: 'full', note: '' });
  await put('full.json', atTheLimit.replace('""', `"${'x'.repeat(64 * 1024 - atTheLimit.length)}"`));
  // Not JSON, so a file that was parsed would be reported as such.
  await put('huge.json', '{'.repeat(64 * 1024 + 1));

  const { files, problems } = await read();

  assert.deepEqual(
    files.map((file) => file.name),
    ['full'],
  );
  assert.equal(problems.length, 1);
  assert.equal(problems[0].file, 'registry/plugins/huge.json');
  assert.match(problems[0].message, /larger than 64 KiB/);
});

test('refuses a manifest, an index or a plugins folder that is a symbolic link', async () => {
  await writeFile(join(root, 'elsewhere.json'), JSON.stringify(manifest));
  await rm(join(registry, 'manifest.json'));
  await symlink(join(root, 'elsewhere.json'), join(registry, 'manifest.json'));
  await symlink(join(root, 'elsewhere.json'), join(registry, 'index.json'));
  await rm(join(registry, 'plugins'), { recursive: true });
  await mkdir(join(root, 'other'));
  await symlink(join(root, 'other'), join(registry, 'plugins'));

  const { problems } = await read();

  assert.deepEqual(
    problems.map((problem) => problem.file),
    ['registry/manifest.json', 'registry/index.json', 'registry/plugins'],
  );
  for (const problem of problems) {
    assert.match(problem.message, /symbolic link/);
  }
});

test("prints a problem on one line, so a submission's text cannot write a workflow command", () => {
  const line = formatProblem('error', {
    file: 'registry/plugins/a\n::add-mask::b.json',
    message: 'first\r\n::stop-commands::x ##[add-mask]y \u001b[2J',
  });

  assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
  assert.ok(line.startsWith('error '));
  assert.ok(!line.includes('##['));
});

/** A copy of the builder beside the temporary registry, and its path. */
const copyScript = async () => {
  await cp(fileURLToPath(new URL('./build-index.mjs', import.meta.url)), join(root, 'scripts', 'build-index.mjs'));
  await writeFile(join(root, 'package.json'), '{ "type": "module" }');
  return join(root, 'scripts', 'build-index.mjs');
};

test('refuses to write or pass an index over 8 MiB, which a server could not read whole', async () => {
  const script = await copyScript();
  const index = join(registry, 'index.json');
  // Each file is under the entry limit; together they are over the index's.
  for (let number = 0; number < 140; number += 1) {
    await put(`big-${number}.json`, { slug: `big-${number}`, note: 'x'.repeat(63 * 1024) });
  }
  await writeFile(index, 'before\n');

  for (const options of [[], ['--check']]) {
    await assert.rejects(run(process.execPath, [script, ...options]), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /^error registry\/index\.json: .*8 MiB/);
      return true;
    });
  }
  assert.equal(await readFile(index, 'utf8'), 'before\n');
});

test('--check exits 1 and names "npm run index" when index.json is stale, and 0 when it is current', async () => {
  const script = await copyScript();
  const index = join(registry, 'index.json');
  await put('demo.json', { slug: 'demo' });
  await writeFile(index, 'stale\n');

  await assert.rejects(run(process.execPath, [script, '--check']), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /npm run index/);
    return true;
  });
  assert.equal(await readFile(index, 'utf8'), 'stale\n');

  await run(process.execPath, [script]);
  assert.deepEqual(JSON.parse(await readFile(index, 'utf8')).plugins, [{ slug: 'demo' }]);
  await run(process.execPath, [script, '--check']);

  // A problem stops the write.
  await put('broken.json', '{');
  const before = await readFile(index, 'utf8');
  await assert.rejects(run(process.execPath, [script]), /registry\/plugins\/broken\.json/);
  assert.equal(await readFile(index, 'utf8'), before);
});

// The guard that runs the builder compares paths, and Node resolves a symlink
// for the module's own.
test('runs when its path goes through a symlink', async () => {
  const script = await copyScript();
  await symlink(script.replace('build-index.mjs', ''), join(root, 'linked'));
  await put('demo.json', { slug: 'demo' });

  await run(process.execPath, [join(root, 'linked', 'build-index.mjs')]);

  assert.deepEqual(JSON.parse(await readFile(join(registry, 'index.json'), 'utf8')).plugins, [{ slug: 'demo' }]);
});
