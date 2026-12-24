import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { checkArtifact } from './check-artifact.mjs';
import { loadServerChecks } from './server-checks.mjs';

const backend = process.env.BGE_BACKEND_DIR ?? fileURLToPath(new URL('../backend', import.meta.url));
const ORIGIN = 'https://artifacts.test';

/** What the local server answers, by path. */
const routes = new Map();

let server;
let httpServer;
let localOrigin;
let good;
let buildArtifact;

const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');

const serve = (path, body, headers = {}) => routes.set(path, (response) => response.writeHead(200, headers).end(body));

const redirect = (path, location) => routes.set(path, (response) => response.writeHead(302, { location }).end());

/**
 * Sends requests for `artifacts.test` to the local server, and records every
 * address asked for, whatever its protocol.
 */
const recordingFetch = () => {
  const asked = [];

  return {
    asked,
    fetch: (address, init) => {
      asked.push(String(address));
      return fetch(String(address).replace(/^https?:\/\/artifacts\.test/, localOrigin), init);
    },
  };
};

const releaseFor = (path, bytes, overrides = {}) => ({
  file: 'registry/plugins/demo-sink.json',
  slug: 'demo-sink',
  category: 'feedback-sink',
  channel: 'stable',
  version: '1.2.0',
  tarballUrl: `${ORIGIN}${path}`,
  sha256: sha256Of(bytes),
  ...overrides,
});

const run = (release, { checks = server, fetcher = recordingFetch(), timeoutMs = 10_000 } = {}) =>
  checkArtifact(release, checks, { fetch: fetcher.fetch, timeoutMs });

/** Asserts that `problems` is one problem, on the release's file and channel, saying `text`. */
const assertProblem = (problems, text) => {
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.equal(problems[0].file, 'registry/plugins/demo-sink.json');
  assert.match(problems[0].message, /^releases\.stable: /);
  assert.match(problems[0].message, text);
};

/** Asserts that the release has exactly one error saying `text`, and no warning. */
const assertOneProblem = ({ errors, warnings }, text) => {
  assertProblem(errors, text);
  assert.deepEqual(warnings, []);
};

const NOTHING = { errors: [], warnings: [] };

/** A plugin that imports whatever it is told to, which the scan cannot judge. */
const COMPUTED_IMPORT = 'export default (name) => import(name);\n';

before(async () => {
  server = await loadServerChecks(backend);

  const library = (name) => import(pathToFileURL(join(backend, 'libs/plugin', name, 'dist/index.js')).href);
  const { buildPluginTarball } = await library('analysis');
  const { buildPluginManifest } = await library('manifest');

  buildArtifact = (code = 'export default () => undefined;\n') =>
    buildPluginTarball([
      {
        name: 'demo-sink-1.2.0/package.json',
        content: JSON.stringify({ name: 'demo-sink', version: '1.2.0', type: 'module' }),
      },
      {
        name: 'demo-sink-1.2.0/manifest.json',
        content: JSON.stringify(buildPluginManifest({ bgeCompat: '>=0.0.0' })),
      },
      { name: 'demo-sink-1.2.0/dist/index.js', content: code },
    ]);
  good = await buildArtifact();

  httpServer = createServer((request, response) => {
    const route = routes.get(request.url);

    if (route === undefined) {
      response.writeHead(404).end('not found');
      return;
    }

    route(response);
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  localOrigin = `http://127.0.0.1:${httpServer.address().port}`;
  serve('/good.tgz', good);
});

after(() => {
  httpServer.closeAllConnections();
  httpServer.close();
});

describe('checkArtifact', () => {
  test('passes a good artifact', async () => {
    assert.deepEqual(await run(releaseFor('/good.tgz', good)), NOTHING);
  });

  test('passes a checksum written in capitals, as the server does', async () => {
    const release = releaseFor('/good.tgz', good);

    assert.deepEqual(await run({ ...release, sha256: release.sha256.toUpperCase() }), NOTHING);
  });

  test('reports a link that answers 404', async () => {
    assertOneProblem(await run(releaseFor('/missing.tgz', good)), /status 404/);
  });

  test('reports another checksum', async () => {
    const release = releaseFor('/good.tgz', good, { sha256: 'c'.repeat(64) });

    assertOneProblem(await run(release), new RegExp(`checksum.*${sha256Of(good)}`));
  });

  test('reports a file that is not gzip', async () => {
    const page = Buffer.from('<!doctype html>');
    serve('/page.tgz', page);

    assertOneProblem(await run(releaseFor('/page.tgz', page)), /not-gzip/);
  });

  test("reports an artifact whose plugin manifest has another slug than the entry's", async () => {
    assertOneProblem(await run(releaseFor('/good.tgz', good, { slug: 'other-sink' })), /slug demo-sink.*other-sink/);
  });

  test("reports an artifact whose plugin manifest has another version than the entry's", async () => {
    assertOneProblem(await run(releaseFor('/good.tgz', good, { version: '1.3.0' })), /version 1\.2\.0.*1\.3\.0/);
  });

  test("reports an artifact whose plugin manifest has another category than the entry's", async () => {
    const release = releaseFor('/good.tgz', good, { category: 'data-gateway' });

    assertOneProblem(await run(release), /category feedback-sink.*data-gateway/);
  });

  test("quotes the plugin author CLI's code for a forbidden import", async () => {
    const bad = await buildArtifact("import axios from 'axios';\nexport default () => axios;\n");
    serve('/axios.tgz', bad);

    assertOneProblem(await run(releaseFor('/axios.tgz', bad)), /esm-import at dist\/index\.js: .*axios/);
  });

  test("warns, with no error, about what the plugin author CLI's scan could not judge", async () => {
    const vague = await buildArtifact(COMPUTED_IMPORT);
    serve('/vague.tgz', vague);
    const { errors, warnings } = await run(releaseFor('/vague.tgz', vague));

    assert.deepEqual(errors, []);
    assertProblem(warnings, /warns: non-literal-import at dist\/index\.js: /);
  });

  test('keeps the warnings of an artifact it refuses', async () => {
    const bad = await buildArtifact(`import axios from 'axios';\n${COMPUTED_IMPORT}`);
    serve('/bad-and-vague.tgz', bad);
    const { errors, warnings } = await run(releaseFor('/bad-and-vague.tgz', bad));

    assertProblem(errors, /esm-import/);
    assertProblem(warnings, /non-literal-import/);
  });

  test('reports the first 20 errors and warnings, then how many more there are', async () => {
    const items = (count) => Array.from({ length: count }, (_, number) => ({ code: `CODE_${number}`, message: 'm' }));
    const checks = { ...server, runValidate: async () => ({ errors: items(25), notes: [], warnings: items(22) }) };
    const { errors, warnings } = await run(releaseFor('/good.tgz', good), { checks });

    assert.equal(errors.length, 21);
    assert.match(errors[19].message, /CODE_19/);
    assert.match(errors[20].message, /^releases\.stable: 5 more errors from bge-plugin validate/);
    assert.equal(warnings.length, 21);
    assert.match(warnings[20].message, /^releases\.stable: 2 more warnings from bge-plugin validate/);
  });

  test('removes its work folder when a check fails', async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'registry-test-'));
    const previous = process.env.TMPDIR;
    let artifact;
    const checks = {
      ...server,
      runValidate: async (path) => {
        artifact = path;
        throw new Error('broken on purpose');
      },
    };

    try {
      process.env.TMPDIR = temporary;
      assertOneProblem(await run(releaseFor('/good.tgz', good), { checks }), /broken on purpose/);
      // The artifact was there, so an empty folder means it was removed.
      assert.ok(artifact.startsWith(temporary), artifact);
      assertOneProblem(await run(releaseFor('/missing.tgz', good)), /status 404/);
      assert.deepEqual(await readdir(temporary), []);
    } finally {
      if (previous === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = previous;
      }

      await rm(temporary, { recursive: true, force: true });
    }
  });

  test('refuses a body the server sends compressed in transit, since a server keeps the bytes as they arrive', async () => {
    serve('/encoded.tgz', gzipSync(good), { 'content-encoding': 'gzip' });

    assertOneProblem(await run(releaseFor('/encoded.tgz', good)), /Content-Encoding/);
  });

  test('stops a download that passes the size cap', async () => {
    let closed;
    const stopped = new Promise((resolve) => (closed = resolve));
    routes.set('/endless.tgz', (response) => {
      const send = () => {
        while (!response.destroyed && response.write(Buffer.alloc(4096))) {
          // Keep writing until the socket is full or closed.
        }
      };
      response.on('drain', send);
      response.on('close', closed);
      send();
    });
    const checks = { ...server, PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES: 10_000 };

    assertOneProblem(await run(releaseFor('/endless.tgz', good), { checks }), /larger than 10000 bytes/);
    await stopped;
  });

  test('gives up on a server that never answers', async () => {
    routes.set('/silent.tgz', () => undefined);

    assertOneProblem(await run(releaseFor('/silent.tgz', good), { timeoutMs: 300 }), /within 0\.3 seconds/);
  });

  test('gives up on a server that sends a byte now and then forever', async () => {
    routes.set('/trickle.tgz', (response) => {
      response.writeHead(200);
      const timer = setInterval(() => response.write('a'), 20);
      response.on('close', () => clearInterval(timer));
    });

    assertOneProblem(await run(releaseFor('/trickle.tgz', good), { timeoutMs: 300 }), /within 0\.3 seconds/);
  });

  test('follows five https redirects', async () => {
    for (let hop = 0; hop < 5; hop += 1) {
      redirect(`/five/${hop}`, hop === 4 ? '/good.tgz' : `${ORIGIN}/five/${hop + 1}`);
    }

    assert.deepEqual(await run(releaseFor('/five/0', good)), NOTHING);
  });

  test('refuses a sixth redirect, without asking for where it leads', async () => {
    for (let hop = 0; hop < 6; hop += 1) {
      redirect(`/six/${hop}`, hop === 5 ? '/good.tgz' : `/six/${hop + 1}`);
    }

    const fetcher = recordingFetch();

    assertOneProblem(await run(releaseFor('/six/0', good), { fetcher }), /more than 5 redirects/);
    assert.equal(fetcher.asked.length, 6);
  });

  test('refuses a redirect through http, and never asks for that address', async () => {
    redirect('/down', 'http://artifacts.test/up');
    redirect('/up', `${ORIGIN}/good.tgz`);
    const fetcher = recordingFetch();

    assertOneProblem(await run(releaseFor('/down', good), { fetcher }), /https.*http:\/\/artifacts\.test\/up/);
    assert.deepEqual(fetcher.asked, [`${ORIGIN}/down`]);
  });

  test('never asks for an http link', async () => {
    const fetcher = recordingFetch();
    const release = releaseFor('/good.tgz', good, { tarballUrl: 'http://artifacts.test/good.tgz' });

    assertOneProblem(await run(release, { fetcher }), /https/);
    assert.deepEqual(fetcher.asked, []);
  });

  test('never asks for a link with a password, at the start or after a redirect, and never prints it', async () => {
    redirect('/private', 'https://user:hunter2@artifacts.test/good.tgz');
    const direct = releaseFor('/good.tgz', good, { tarballUrl: 'https://user:hunter2@artifacts.test/good.tgz' });

    for (const [release, asked] of [
      [direct, []],
      [releaseFor('/private', good), [`${ORIGIN}/private`]],
    ]) {
      const fetcher = recordingFetch();
      const result = await run(release, { fetcher });

      assertOneProblem(result, /user name or password/);
      assert.ok(!result.errors[0].message.includes('hunter2'));
      assert.deepEqual(fetcher.asked, asked);
    }
  });
});
