/**
 * `npm run check`: checks every entry, and the plugin artifacts of the
 * releases that differ from a base ref (BoardGamesEmpire/backend#1098). When
 * `backend-commit` differs from the base, the rules may have changed, so it
 * checks every release.
 *
 * Options: `--base <git ref>` (default `origin/master`) or `--all`, which
 * checks every release. The backend checkout is `BGE_BACKEND_DIR`, or
 * `./backend`.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { formatProblem, printable, readRegistry, renderIndex } from './build-index.mjs';
import { checkArtifact } from './check-artifact.mjs';
import { annotation, checkEntries, releasesToCheck } from './check-entries.mjs';
import { loadServerChecks } from './server-checks.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

const git = async (...args) => {
  const { stdout } = await promisify(execFile)('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });

  return stdout;
};

/**
 * The index at `ref`, or `null` when every release has to be checked: that
 * commit has no index, or names another backend commit.
 */
const readBaseIndex = async (ref) => {
  let commit;

  try {
    commit = (await git('rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)).trim();
  } catch {
    throw new Error(`There is no git ref "${ref}" here. Fetch it, name another with --base, or use --all.`);
  }

  const atBase = (path) => git('show', `${commit}:${path}`).catch(() => null);
  const pin = await readFile(join(root, 'backend-commit'), 'utf8').catch(() => null);

  return (await atBase('backend-commit'))?.trim() === pin?.trim() ? atBase('registry/index.json') : null;
};

const count = (number, one, many) => `${number} ${number === 1 ? one : many}`;

const main = async () => {
  const { values } = parseArgs({
    options: {
      all: { type: 'boolean', default: false },
      base: { type: 'string', default: 'origin/master' },
    },
  });
  const backendDir = process.env.BGE_BACKEND_DIR ? resolve(process.env.BGE_BACKEND_DIR) : join(root, 'backend');
  const server = await loadServerChecks(backendDir);
  const { manifest, files, problems } = await readRegistry(join(root, 'registry'));
  const baseIndex = values.all ? null : await readBaseIndex(values.base);
  let failed = false;

  const report = (level, problem) => {
    failed ||= level === 'error';
    console.log(formatProblem(level, problem));

    if (process.env.GITHUB_ACTIONS) {
      console.log(annotation(level, problem));
    }
  };

  // Built from the entry files. `npm run index -- --check` compares the
  // committed index with them.
  const { errors, warnings } = checkEntries(files, renderIndex(manifest, files), server);

  for (const problem of [...problems, ...errors]) {
    report('error', problem);
  }

  for (const problem of warnings) {
    report('warning', problem);
  }

  const releases = releasesToCheck(baseIndex, files, server.PLUGIN_RELEASE_CHANNELS);

  // One at a time, so only one plugin artifact is on disk.
  for (const release of releases) {
    // An artifact that makes Node run out of memory in the scan can't be
    // caught, so the last line of the log has to name it.
    console.log(printable(`checking ${release.file} releases.${release.channel} ${release.version}`));
    const result = await checkArtifact(release, server);

    for (const problem of result.errors) {
      report('error', problem);
    }

    for (const problem of result.warnings) {
      report('warning', problem);
    }
  }

  console.log(`${count(files.length, 'entry', 'entries')}, ${count(releases.length, 'release', 'releases')} checked`);

  return failed ? 1 : 0;
};

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`error ${printable(error.message)}`);
  process.exitCode = 1;
}
