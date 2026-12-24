import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderIndex } from './build-index.mjs';
import { annotation, checkEntries, releasesToCheck } from './check-entries.mjs';
import { loadServerChecks } from './server-checks.mjs';

const backend = process.env.BGE_BACKEND_DIR ?? fileURLToPath(new URL('../backend', import.meta.url));
const manifest = { registrySchemaVersion: 1, slug: 'bge-official', name: 'Test registry' };
const sha256 = 'a'.repeat(64);
const path = 'registry/plugins/data-gateway-demo.json';
const release = { version: '1.0.0', tarballUrl: 'https://example.com/demo-1.0.0.tgz', sha256 };
const organizationLink = 'https://github.com/BoardGamesEmpire/backend/releases/download/x/y.tgz';

const base = () => ({
  slug: 'data-gateway-demo',
  displayName: { en: 'Demo' },
  description: 'A demo plugin.',
  author: { name: 'Demo Author' },
  category: 'data-gateway',
  releases: { stable: { ...release } },
});

const fileOf = (entry, name = 'data-gateway-demo') => ({ file: `registry/plugins/${name}.json`, name, entry });

/** The base entry with one change, as the text of an entry file would give it. */
const changed = (change) => {
  const entry = base();
  change(entry);
  return JSON.parse(JSON.stringify(entry));
};

/** The base entry with more members written into its JSON text, for names an object literal cannot set. */
const withText = (find, extra) => JSON.parse(JSON.stringify(base()).replace(find, `${find}${extra},`));

let server;

before(async () => {
  server = await loadServerChecks(backend);
});

/** Checks one entry file beside an index with no plugins, so every problem is the file's own. */
const check = (entry, name) => checkEntries([fileOf(entry, name)], renderIndex(manifest, []), server);

/** Asserts that the entry has exactly one error, on `field`, saying `text`. */
const assertOneError = (entry, field, text, name) => {
  const { errors } = check(entry, name);

  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.equal(errors[0].file, `registry/plugins/${name ?? 'data-gateway-demo'}.json`);
  assert.ok(errors[0].message.startsWith(`${field}: `), errors[0].message);
  assert.match(errors[0].message, text);
};

const assertNothing = (entry) => assert.deepEqual(check(entry), { errors: [], warnings: [] });

describe('checkEntries', () => {
  test('passes the base entry', () => assertNothing(base()));

  test('refuses a field the schema does not know, wherever it is', () => {
    const unknown = /is not a field/;

    assertOneError(
      changed((entry) => (entry.homepageURL = 'https://example.com')),
      'homepageURL',
      unknown,
    );
    assertOneError(
      changed((entry) => (entry.author.email = 'a@example.com')),
      'author.email',
      unknown,
    );
    assertOneError(
      changed((entry) => (entry.releases.stable.size = 12)),
      'releases.stable.size',
      unknown,
    );
  });

  test('refuses an unknown field named like something every object has', () => {
    const unknown = /is not a field/;

    assertOneError(withText('{', '"constructor":"x"'), 'constructor', unknown);
    assertOneError(withText('{', '"__proto__":{"a":1}'), '__proto__', unknown);
    // The schema drops this one without a word, so only the comparison sees it.
    assertOneError(withText('"releases":{', '"__proto__":{}'), 'releases.__proto__', unknown);
  });

  test('passes the review fields at the top of an entry, and nowhere else', () => {
    const reviewed = { addedToRegistry: '2026-01-01', lastReviewedAt: '2026-01-01', reviewedBy: '@someone' };

    assertNothing({ ...base(), ...reviewed });

    for (const [field, value] of Object.entries(reviewed)) {
      assertOneError(
        changed((entry) => (entry.author[field] = value)),
        `author.${field}`,
        /is not a field/,
      );
    }
  });

  test("reports what the server's schema refuses", () => {
    assertOneError(
      changed((entry) => (entry.category = 'media_integration')),
      'category',
      /media-integration/,
    );
    assertOneError(
      changed((entry) => (entry.releases = { nightly: release })),
      'releases',
      /nightly/,
    );
    assertOneError(
      changed((entry) => (entry.releases.stable.version = 'v1.0.0')),
      'releases.stable.version',
      /canonical semver/,
    );
  });

  const linkFields = {
    sourceUrl: (entry, link) => (entry.sourceUrl = link),
    homepageUrl: (entry, link) => (entry.homepageUrl = link),
    manifestUrl: (entry, link) => (entry.manifestUrl = link),
    'releases.stable.tarballUrl': (entry, link) => (entry.releases.stable.tarballUrl = link),
  };

  for (const [field, set] of Object.entries(linkFields)) {
    test(`refuses an http link, and a user name or password, in ${field}`, () => {
      assertOneError(
        changed((entry) => set(entry, 'http://example.com/a.tgz')),
        field,
        /https/,
      );

      for (const link of ['https://user@example.com/a.tgz', 'https://:secret@example.com/a.tgz']) {
        const entry = changed((value) => set(value, link));

        assertOneError(entry, field, /user name or password/);
        assert.ok(!check(entry).errors[0].message.includes('secret'));
      }
    });
  }

  test('refuses a reserved plugin slug', () => {
    assertOneError(
      changed((entry) => (entry.slug = 'installed')),
      'slug',
      /reserved/,
      'installed',
    );
  });

  test("refuses a file whose name is not the entry's slug", () => {
    assertOneError(
      changed((entry) => (entry.slug = 'foo-baz')),
      'slug',
      /foo-bar\.json/,
      'foo-bar',
    );
  });

  const official = (link) =>
    changed((entry) => {
      entry.official = true;
      entry.releases.stable.tarballUrl = link;
    });

  test("passes an official entry whose release is the organization's on GitHub", () => {
    assertNothing(official(organizationLink));
  });

  // Each link differs from a release download of the organization's in one way.
  const lookalikes = [
    'https://github.com.evil.example/BoardGamesEmpire/backend/releases/download/x/y.tgz',
    'https://github.com:8443/BoardGamesEmpire/backend/releases/download/x/y.tgz',
    'https://github.com/BoardGamesEmpire/../evil/backend/releases/download/x/y.tgz',
    'https://github.com/BoardGamesEmpire/%2e%2e/evil/backend/releases/download/x/y.tgz',
    'https://github.com/BoardGamesEmpire/backend/releases/download/..%2f..%2f..%2f..%2f..%2fevil/y.tgz',
    'https://github.com/BoardGamesEmpire/backend/releases/download/x%5c..%5c..%5cevil/y.tgz',
    'https://github.com/BoardGamesEmpire/backend/releases/download/%zz/y.tgz',
    'https://github.com/BoardGamesEmpire-evil/backend/releases/download/x/y.tgz',
    // GitHub serves a fork's commits and pull requests under the parent's path.
    'https://github.com/BoardGamesEmpire/backend/raw/4162004070bbf1f5eb65dead327cb9f27d616f09/y.tgz',
    'https://github.com/BoardGamesEmpire/backend/raw/refs/pull/1/head/y.tgz',
  ];

  for (const link of lookalikes) {
    test(`refuses an official entry with a release at ${link}`, () => {
      assertOneError(official(link), 'releases.stable.tarballUrl', /official/);
    });
  }

  test('refuses an official entry with no release, which would still show the official badge', () => {
    assertOneError(
      changed((entry) => {
        entry.official = true;
        entry.releases = {};
      }),
      'releases',
      /official.*at least one release/,
    );
    assertNothing(changed((entry) => (entry.releases = {})));
  });

  test('reports the first 20 problems of an entry, then how many more there are', () => {
    const fields = Object.fromEntries(Array.from({ length: 30 }, (_, number) => [`extra${number}`, 1]));
    const { errors } = check({ ...base(), ...fields });

    assert.equal(errors.length, 21);
    assert.match(errors[19].message, /^extra19: /);
    assert.deepEqual(errors[20], { file: path, message: '10 more problems in this entry are not shown' });
  });

  test('refuses an index too large for a server to read', () => {
    const big = renderIndex(manifest, [fileOf({ ...base(), description: 'x'.repeat(9 * 1024 * 1024) })]);
    const { errors } = checkEntries([], big, server);

    assert.equal(errors.length, 1);
    assert.equal(errors[0].file, 'registry/index.json');
    assert.match(errors[0].message, /8 MiB/);
  });

  test('warns about a prerelease version on the stable release channel, and not on beta', () => {
    const { errors, warnings } = check(changed((entry) => (entry.releases.stable.version = '1.1.0-beta.1')));

    assert.deepEqual(errors, []);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].file, path);
    assert.match(warnings[0].message, /^releases\.stable\.version: .*prerelease/);
    assertNothing(changed((entry) => (entry.releases = { beta: { ...release, version: '1.1.0-beta.1' } })));
  });

  test("refuses an index under another slug than the official registry's", () => {
    const { errors } = checkEntries([], renderIndex({ ...manifest, slug: 'other-registry' }, []), server);

    assert.equal(errors.length, 1);
    assert.equal(errors[0].file, 'registry/index.json');
    assert.match(errors[0].message, /bge-official/);
  });

  test("refuses an index the server's reader would skip an entry of", () => {
    const index = renderIndex(manifest, [fileOf(changed((entry) => (entry.category = 'nope')))]);
    const { errors } = checkEntries([], index, server);

    assert.equal(errors.length, 1);
    assert.equal(errors[0].file, 'registry/index.json');
    assert.match(errors[0].message, /data-gateway-demo.*category/);
  });

  test('refuses an index the server cannot read at all', () => {
    const newer = checkEntries([], renderIndex({ ...manifest, registrySchemaVersion: 2 }, []), server);
    const nameless = checkEntries([], renderIndex({ registrySchemaVersion: 1, slug: 'bge-official' }, []), server);

    assert.match(newer.errors[0].message, /registrySchemaVersion 2/);
    assert.match(nameless.errors[0].message, /name/);
  });

  test("says a bad entry's mistake once, on its file", () => {
    const file = fileOf(changed((entry) => (entry.category = 'nope')));
    const { errors } = checkEntries([file], renderIndex(manifest, [file]), server);

    assert.equal(errors.length, 1);
    assert.equal(errors[0].file, path);
  });

  test('passes an index with no plugins, with no warning', () => {
    assert.deepEqual(checkEntries([], renderIndex(manifest, []), server), { errors: [], warnings: [] });
  });
});

describe('releasesToCheck', () => {
  const other = { version: '2.0.0', tarballUrl: 'https://example.com/demo-2.0.0.tgz', sha256: 'b'.repeat(64) };
  const withReleases = (releases) => fileOf({ ...base(), releases });
  const baseIndex = renderIndex(manifest, [withReleases({ stable: release })]);
  const expected = (channel, value) => ({
    file: path,
    slug: 'data-gateway-demo',
    category: base().category,
    channel,
    ...value,
  });
  const toCheck = (baseIndexText, files) => releasesToCheck(baseIndexText, files, server.PLUGIN_RELEASE_CHANNELS);

  test('takes every release when there is no base index', () => {
    const files = [withReleases({ stable: release, beta: other })];

    assert.deepEqual(toCheck(null, files), [expected('stable', release), expected('beta', other)]);
  });

  test('takes nothing when a release is unchanged', () => {
    assert.deepEqual(toCheck(baseIndex, [withReleases({ stable: release })]), []);
  });

  for (const [field, value] of Object.entries(other)) {
    test(`takes a release whose ${field} changed`, () => {
      const next = { ...release, [field]: value };

      assert.deepEqual(toCheck(baseIndex, [withReleases({ stable: next })]), [expected('stable', next)]);
    });
  }

  // Or an entry could move to another category without its artifact being read.
  test("takes an unchanged release when the entry's category changed", () => {
    const moved = fileOf({ ...base(), category: 'feedback-sink', releases: { stable: release } });

    assert.deepEqual(toCheck(baseIndex, [moved]), [{ ...expected('stable', release), category: 'feedback-sink' }]);
  });

  // A server never offers one, so a made-up channel must not queue a download.
  test('leaves out a release on a channel a server does not know', () => {
    assert.deepEqual(toCheck(null, [withReleases({ nightly: release, stable: other })]), [expected('stable', other)]);
  });

  test('takes a release on a new release channel, and only that one', () => {
    const files = [withReleases({ stable: release, beta: other })];

    assert.deepEqual(toCheck(baseIndex, files), [expected('beta', other)]);
  });

  test('takes the same slug, version, link and checksum on two release channels once', () => {
    const files = [withReleases({ stable: release, beta: release })];

    assert.deepEqual(toCheck(null, files), [expected('stable', release)]);
  });

  test('takes the same link and checksum under two versions both, since the artifact can match only one', () => {
    const next = { ...release, version: '1.0.1' };

    assert.deepEqual(toCheck(null, [withReleases({ stable: release, beta: next })]), [
      expected('stable', release),
      expected('beta', next),
    ]);
  });

  test('leaves out a release that is not three strings, which checkEntries reports', () => {
    const broken = [null, 'x', { ...release, sha256: 1 }];

    for (const value of broken) {
      assert.deepEqual(toCheck(null, [withReleases({ stable: value })]), []);
    }

    assert.deepEqual(toCheck(null, [fileOf({ ...base(), releases: null })]), []);
  });
});

test('annotation escapes what GitHub reads as the end of a property or a line', () => {
  const problem = { file: 'registry/plugins/a:b,c%d\r\n.json', message: '50%: a,b\r\n::stop-commands::x' };

  assert.equal(
    annotation('error', problem),
    '::error file=registry/plugins/a%3Ab%2Cc%25d%0D%0A.json::50%25: a,b%0D%0A::stop-commands::x',
  );
  assert.equal(annotation('warning', { file: 'a.json', message: 'b' }), '::warning file=a.json::b');
});

describe('loadServerChecks', () => {
  test("reads the server's rules and version from a built backend checkout", () => {
    assert.ok(server.RESERVED_PLUGIN_SLUGS.has('installed'));
    assert.equal(server.PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES, 100 * 1024 * 1024);
    assert.match(server.bgeVersion, /^\d+\.\d+\.\d+/);
  });

  test('stops when a library no longer has an export it needs', async () => {
    const stale = await mkdtemp(join(tmpdir(), 'registry-test-'));
    await writeFile(join(stale, 'package.json'), '{ "type": "module", "version": "0.0.0" }');
    // Everything but the size cap, whose absence would cap nothing.
    const libraries = {
      manifest: 'export const RESERVED_PLUGIN_SLUGS = 1, parseRegistryIndex = 1, registryEntrySchema = 1;',
      analysis: 'export const extractPluginArchive = 1;',
      toolkit: 'export const runValidate = 1;',
    };

    try {
      for (const [library, code] of Object.entries(libraries)) {
        const dist = join(stale, 'libs/plugin', library, 'dist');
        await mkdir(dist, { recursive: true });
        await writeFile(join(dist, 'index.js'), code);
      }

      await assert.rejects(loadServerChecks(stale), /manifest library.*PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES/);
    } finally {
      await rm(stale, { recursive: true, force: true });
    }
  });

  test('names the build command when the checkout has no build', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'registry-test-'));
    await writeFile(join(empty, 'package.json'), '{ "version": "0.0.0" }');

    try {
      await assert.rejects(loadServerChecks(empty), /npm run nx -- build plugin-toolkit/);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});
