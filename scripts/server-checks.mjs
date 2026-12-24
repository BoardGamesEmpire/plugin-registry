/**
 * The server's own rules, imported from the built libraries of a backend
 * checkout, so this repository never keeps a second copy of a check
 * (BoardGamesEmpire/backend#1098).
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** What the checker takes from each library. */
const EXPORTS = {
  manifest: [
    'PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES',
    'PLUGIN_RELEASE_CHANNELS',
    'RESERVED_PLUGIN_SLUGS',
    'parseRegistryIndex',
    'registryEntrySchema',
  ],
  analysis: ['extractPluginArchive'],
  toolkit: ['runValidate'],
};

/**
 * @typedef {object} ServerChecks
 * @property {number} PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES
 * @property {ReadonlySet<string>} RESERVED_PLUGIN_SLUGS
 * @property {readonly string[]} PLUGIN_RELEASE_CHANNELS
 * @property {string} bgeVersion The backend's version, which `bgeCompat` is checked against.
 * @property {Function} extractPluginArchive
 * @property {Function} parseRegistryIndex
 * @property {{ safeParse: Function }} registryEntrySchema
 * @property {Function} runValidate
 */

/**
 * @param {string} backendDir
 * @returns {Promise<ServerChecks>}
 */
export const loadServerChecks = async (backendDir) => {
  const libraries = Object.entries(EXPORTS).map(([library, names]) => ({
    library,
    names,
    entry: join(backendDir, 'libs/plugin', library, 'dist/index.js'),
  }));

  if (libraries.some(({ entry }) => !existsSync(entry))) {
    throw new Error(
      `No built plugin libraries in ${backendDir}: run "npm ci" and then "npm run nx -- build plugin-toolkit" there.`,
    );
  }

  const { version } = JSON.parse(await readFile(join(backendDir, 'package.json'), 'utf8'));
  const checks = { bgeVersion: version };

  for (const { library, names, entry } of libraries) {
    const module = await import(pathToFileURL(entry).href);

    for (const name of names) {
      // A rule the pinned commit renamed must stop the run: a missing size
      // cap, for one, would otherwise cap nothing.
      if (module[name] === undefined) {
        throw new Error(`The ${library} library in ${backendDir} has no export named ${name}.`);
      }

      checks[name] = module[name];
    }
  }

  return checks;
};
