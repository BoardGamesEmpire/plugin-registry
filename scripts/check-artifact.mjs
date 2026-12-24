/**
 * Checks one release's plugin artifact: that it downloads, matches its
 * checksum, passes `bge-plugin validate` and declares the entry's slug,
 * category and version (BoardGamesEmpire/backend#1098).
 *
 * The link and the bytes come from strangers. Nothing from the artifact is
 * ever run.
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { capProblems } from './check-entries.mjs';

/** @typedef {import('./check-entries.mjs').Release} Release */
/** @typedef {import('./build-index.mjs').Problem} Problem */
/** @typedef {import('./server-checks.mjs').ServerChecks} ServerChecks */

/** The server's own default. */
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

/** A download refused by one of the rules here, with a sentence for the report. */
class Refusal extends Error {}

/** Refused before the address is asked for. */
const requireAllowed = (url) => {
  // Checked first, so no message below can repeat a password.
  if (url.username !== '' || url.password !== '') {
    throw new Refusal('the link, or a redirect from it, holds a user name or password');
  }

  if (url.protocol !== 'https:') {
    throw new Refusal(`the download must use https at every step, and this address does not: ${url.href}`);
  }
};

/** Writes the body to `destination`, stopping at the cap, and returns its SHA-256. */
const save = async (body, destination, { signal, maxBytes }) => {
  const hash = createHash('sha256');
  let bytes = 0;

  await pipeline(
    body ?? [],
    async function* (chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.length;

        if (bytes > maxBytes) {
          throw new Refusal(`the download is larger than ${maxBytes} bytes, the most a server accepts`);
        }

        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(destination, { flags: 'wx' }),
    { signal },
  );

  return hash.digest('hex');
};

/** Follows redirects by hand, so that every address is judged before it is asked for. */
const download = async (link, destination, { fetch, signal, maxBytes }) => {
  let url = new URL(link);

  for (let redirects = 0; ; redirects += 1) {
    requireAllowed(url);

    const response = await fetch(url.href, {
      headers: { 'accept-encoding': 'identity' },
      redirect: 'manual',
      signal,
    });
    const refuse = async (message) => {
      await response.body?.cancel();
      throw new Refusal(message);
    };

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');

      if (location === null) {
        await refuse(`the link answered with status ${response.status} and no address to go to`);
      }

      if (redirects === MAX_REDIRECTS) {
        await refuse(`the link sends the download through more than ${MAX_REDIRECTS} redirects`);
      }

      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }

    if (response.status !== 200) {
      await refuse(`the link answered with status ${response.status}`);
    }

    // A server hashes the bytes as they arrive; `fetch` would decompress them.
    const encoding = response.headers.get('content-encoding');

    if (encoding !== null && encoding.toLowerCase() !== 'identity') {
      await refuse(`the link sends a Content-Encoding (${encoding}); serve the plugin artifact without one`);
    }

    return save(response.body, destination, { signal, maxBytes });
  }
};

const describeError = (error) =>
  error.cause?.message === undefined ? error.message : `${error.message} (${error.cause.message})`;

/**
 * Warnings never fail a run; they tell a reviewer what the check could not
 * judge, such as a file the scan could not read.
 *
 * @param {Release} release
 * @param {ServerChecks} server
 * @param {{ fetch?: typeof fetch, timeoutMs?: number }} [options] `timeoutMs`
 *   covers every request and the whole body.
 * @returns {Promise<{ errors: Problem[], warnings: Problem[] }>}
 */
export const checkArtifact = async (release, server, options = {}) => {
  const { fetch = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const problem = (message) => ({ file: release.file, message: `releases.${release.channel}: ${message}` });
  const workDir = await mkdtemp(join(tmpdir(), 'bge-registry-'));
  let warnings = [];
  const refused = (...messages) => ({ errors: messages.map(problem), warnings });

  /** The lines of the plugin author CLI's report, capped. */
  const reported = (items, verb, noun) =>
    capProblems(
      items.map(({ code, at, message }) =>
        problem(`bge-plugin validate ${verb}: ${code}${at === undefined ? '' : ` at ${at}`}: ${message}`),
      ),
      (more) => problem(`${more} more ${noun} from bge-plugin validate are not shown`),
    );

  try {
    // `runValidate` takes only a path ending in `.tgz`.
    const artifact = join(workDir, 'artifact.tgz');
    const signal = AbortSignal.timeout(timeoutMs);
    let sha256;

    try {
      sha256 = await download(release.tarballUrl, artifact, {
        fetch,
        signal,
        maxBytes: server.PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES,
      });
    } catch (error) {
      if (signal.aborted) {
        return refused(`the download did not finish within ${timeoutMs / 1000} seconds`);
      }

      return refused(error instanceof Refusal ? error.message : `the download failed: ${describeError(error)}`);
    }

    if (sha256 !== release.sha256.toLowerCase()) {
      return refused(`the checksum does not match: the SHA-256 of the download is ${sha256}`);
    }

    const report = await server.runValidate(artifact, {
      acceptImports: [],
      bgeVersion: server.bgeVersion,
      defaultLocale: 'en',
    });
    warnings = reported(report.warnings, 'warns', 'warnings');

    if (report.errors.length > 0) {
      return { errors: reported(report.errors, 'refuses it', 'errors'), warnings };
    }

    const plugin = join(workDir, 'plugin');
    await server.extractPluginArchive(artifact, plugin);
    const manifest = JSON.parse(await readFile(join(plugin, 'manifest.json'), 'utf8'));
    const mismatches = [];

    if (manifest.slug !== release.slug) {
      mismatches.push(`the plugin artifact has slug ${manifest.slug}, and the entry has ${release.slug}`);
    }

    if (manifest.category !== release.category) {
      mismatches.push(
        `the plugin artifact has category ${manifest.category}, and the entry has ${release.category}`,
      );
    }

    if (manifest.version !== release.version) {
      mismatches.push(`the plugin artifact has version ${manifest.version}, and the entry lists ${release.version}`);
    }

    return refused(...mismatches);
  } catch (error) {
    return refused(`the plugin artifact could not be checked: ${describeError(error)}`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
};
