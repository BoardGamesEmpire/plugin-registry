/**
 * Builds `registry/index.json` from `registry/manifest.json` and the entry
 * files in `registry/plugins` (BoardGamesEmpire/backend#1098).
 *
 * The entry files come from strangers: each one is read as data, a bad one
 * becomes a named problem, and the others are still read.
 */
import { realpathSync } from 'node:fs';
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** @typedef {{ file: string, name: string, entry: Record<string, unknown> }} EntryFile */
/** @typedef {{ file: string, message: string }} Problem */

/**
 * A server reads at most 10 MiB of the index (the backend's
 * `MAX_RESPONSE_BYTES`, which it does not export); past that, every server
 * loses the whole plugin registry. So the index stops short of it, and one
 * entry file, which needs a few kilobytes, stops far short.
 */
const MAX_ENTRY_BYTES = 64 * 1024;
const MAX_INDEX_BYTES = 8 * 1024 * 1024;

/** An entry needs four levels. Far deeper ones crash the code that writes the index out again. */
const MAX_DEPTH = 32;

/** Files a folder may hold that are not entries: git's placeholder and the one macOS Finder writes. */
const IGNORED_FILES = new Set(['.gitkeep', '.DS_Store']);

/**
 * Text from a submission, made safe to print on one line of a CI log: control
 * characters are spelled out, and `##[`, which GitHub's runner reads as a
 * command anywhere in a line, is broken up.
 *
 * @param {string} text
 */
export const printable = (text) =>
  text
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    )
    .replaceAll('##[', '## [');

/**
 * One line of the report. It never starts with submitted text, so no line can
 * start a `::` workflow command.
 *
 * @param {'error' | 'warning'} level
 * @param {Problem} problem
 */
export const formatProblem = (level, problem) => `${level} ${printable(problem.file)}: ${printable(problem.message)}`;

/** What is at `path` without following a link, or `null` when nothing is. */
const lstatOrNull = async (path) => {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }

    throw error;
  }
};

const isJsonObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether `value` holds objects or lists more than `levels` deep. */
const deeperThan = (value, levels) =>
  typeof value === 'object' &&
  value !== null &&
  (levels === 0 || Object.values(value).some((child) => deeperThan(child, levels - 1)));

/**
 * The JSON object in `path`, or why there is none. A symbolic link is refused:
 * it could point anywhere, and a server that fetches the file from GitHub gets
 * the link's text, not what it points to.
 */
const readJsonObject = async (path) => {
  const found = await lstatOrNull(path);

  if (found === null) {
    return { message: 'the file is missing' };
  }

  if (found.isSymbolicLink()) {
    return { message: 'is a symbolic link; it must be a plain file' };
  }

  if (!found.isFile()) {
    return { message: 'is not a plain file' };
  }

  // Judged before reading, so a huge file is never held or parsed.
  if (found.size > MAX_ENTRY_BYTES) {
    return { message: `is larger than ${MAX_ENTRY_BYTES / 1024} KiB` };
  }

  let value;

  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    return { message: `is not JSON: ${error.message}` };
  }

  if (!isJsonObject(value)) {
    return { message: 'must hold one JSON object, not a list or a single value' };
  }

  return deeperThan(value, MAX_DEPTH) ? { message: `is nested more than ${MAX_DEPTH} levels deep` } : { value };
};

/** Compares by code unit, so the order is the same on every machine. */
const byCodeUnit = (a, b) => (a < b ? -1 : Number(a > b));

/** @param {string} pluginsDir */
const readEntryFiles = async (pluginsDir) => {
  /** @type {EntryFile[]} */
  const files = [];
  /** @type {Problem[]} */
  const problems = [];
  const folder = 'registry/plugins';
  const found = await lstatOrNull(pluginsDir);

  if (found === null || !found.isDirectory()) {
    const message = found?.isSymbolicLink() ? 'is a symbolic link; it must be a folder' : 'must be a folder';

    return { files, problems: [{ file: folder, message }] };
  }

  const names = (await readdir(pluginsDir)).filter((name) => !IGNORED_FILES.has(name)).sort(byCodeUnit);

  for (const fileName of names) {
    const file = `${folder}/${fileName}`;
    const path = join(pluginsDir, fileName);

    // A link is reported as a link below, whatever its name ends with.
    if (!fileName.endsWith('.json') && !(await lstat(path)).isSymbolicLink()) {
      problems.push({ file, message: 'is not an entry file; every entry is a file whose name ends in .json' });
      continue;
    }

    const read = await readJsonObject(path);

    if (read.value === undefined) {
      problems.push({ file, message: read.message });
      continue;
    }

    files.push({ file, name: fileName.slice(0, -'.json'.length), entry: read.value });
  }

  return { files, problems };
};

/**
 * @param {string} registryDir
 * @returns {Promise<{ manifest: Record<string, unknown>, files: EntryFile[], problems: Problem[] }>}
 */
export const readRegistry = async (registryDir) => {
  /** @type {Problem[]} */
  const problems = [];
  const manifest = await readJsonObject(join(registryDir, 'manifest.json'));

  if (manifest.value === undefined) {
    problems.push({ file: 'registry/manifest.json', message: manifest.message });
  }

  // `npm run index` writes this file, and would write through a link.
  if ((await lstatOrNull(join(registryDir, 'index.json')))?.isSymbolicLink()) {
    problems.push({ file: 'registry/index.json', message: 'is a symbolic link; it must be a plain file' });
  }

  const entries = await readEntryFiles(join(registryDir, 'plugins'));

  return { manifest: manifest.value ?? {}, files: entries.files, problems: [...problems, ...entries.problems] };
};

const sortKey = ({ entry, name }) => (typeof entry.slug === 'string' ? entry.slug : name);

/**
 * The index: the registry manifest's fields, then every entry sorted by slug. It holds
 * no time or date, so the same entries always give the same text.
 *
 * @param {Record<string, unknown>} manifest
 * @param {EntryFile[]} files
 */
export const renderIndex = (manifest, files) => {
  const plugins = files.toSorted((a, b) => byCodeUnit(sortKey(a), sortKey(b))).map((file) => file.entry);

  return `${JSON.stringify({ ...manifest, plugins }, null, 2)}\n`;
};

/**
 * The problem with an index too large for a server to read, or none.
 *
 * @param {string} indexText
 * @returns {Problem[]}
 */
export const indexSizeProblems = (indexText) =>
  Buffer.byteLength(indexText) > MAX_INDEX_BYTES
    ? [
        {
          file: 'registry/index.json',
          message: `is larger than ${MAX_INDEX_BYTES / 1024 / 1024} MiB; a server could not read it whole`,
        },
      ]
    : [];

const readTextOrNull = async (path) => {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }

    throw error;
  }
};

/**
 * Whether Node was started on the module at `moduleUrl`. `import.meta.main`
 * is not used: an older Node leaves it undefined, so the script would do
 * nothing and exit 0.
 */
export const isMain = (moduleUrl) =>
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(moduleUrl);

const main = async () => {
  const { values } = parseArgs({ options: { check: { type: 'boolean', default: false } } });
  const registryDir = fileURLToPath(new URL('../registry', import.meta.url));
  const { manifest, files, problems } = await readRegistry(registryDir);

  const rendered = renderIndex(manifest, files);
  const refusals = [...problems, ...indexSizeProblems(rendered)];

  if (refusals.length > 0) {
    for (const problem of refusals) {
      console.error(formatProblem('error', problem));
    }

    return 1;
  }

  const indexPath = join(registryDir, 'index.json');

  if (!values.check) {
    await writeFile(indexPath, rendered);
    return 0;
  }

  if ((await readTextOrNull(indexPath)) === rendered) {
    return 0;
  }

  console.error('error registry/index.json: is out of date. Run "npm run index" and commit the result.');
  return 1;
};

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
