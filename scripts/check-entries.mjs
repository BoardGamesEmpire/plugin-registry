/**
 * The checks on the entry files and the index, which need no download
 * (BoardGamesEmpire/backend#1098). They are stricter than a server, whose
 * reader drops what it does not know so that one bad entry never hides the
 * rest.
 */

/** @typedef {import('./build-index.mjs').EntryFile} EntryFile */
/** @typedef {import('./build-index.mjs').Problem} Problem */
/** @typedef {import('./server-checks.mjs').ServerChecks} ServerChecks */
/** @typedef {{ file: string, slug: string, category: unknown, channel: string, version: string, tarballUrl: string, sha256: string }} Release */

import { indexSizeProblems } from './build-index.mjs';

const INDEX_FILE = 'registry/index.json';
const OFFICIAL_REGISTRY_SLUG = 'bge-official';

/** Fields a maintainer records at the top of an entry, which the server's schema does not have. */
const REVIEW_FIELDS = new Set(['addedToRegistry', 'lastReviewedAt', 'reviewedBy']);

/** A release download from a repository of the organization. */
const ORGANIZATION_RELEASE_PATH = /^\/BoardGamesEmpire\/[^/]+\/releases\/download\/[^/]+\/./;

/** One entry or release can hold thousands of mistakes; the first ones say enough. */
const MAX_PROBLEMS = 20;

/**
 * The first problems, then one that counts the rest.
 *
 * @param {Problem[]} problems
 * @param {(more: number) => Problem} summary
 */
export const capProblems = (problems, summary) =>
  problems.length > MAX_PROBLEMS
    ? [...problems.slice(0, MAX_PROBLEMS), summary(problems.length - MAX_PROBLEMS)]
    : problems;

const isObject = (value) => typeof value === 'object' && value !== null;

/**
 * The fields of `raw` that the parsed entry lost, as dotted paths. The
 * server's schema drops what it does not know, so this needs no list of known
 * fields. `Object.hasOwn`, not `in`: `in` finds `constructor` and `__proto__`
 * on every object.
 */
const unknownFields = (raw, parsed, path = []) => {
  if (!isObject(raw) || !isObject(parsed)) {
    return [];
  }

  return Object.keys(raw).flatMap((key) => {
    const here = [...path, key];

    if (!Object.hasOwn(parsed, key)) {
      return [here.join('.')];
    }

    return unknownFields(raw[key], parsed[key], here);
  });
};

/**
 * Whether `link` downloads a file from a release of a BoardGamesEmpire
 * repository on GitHub. Other paths under the organization are refused:
 * GitHub serves a fork's commits and pull requests under them, so a stranger
 * could write the file. `host`, not `hostname`, so another port fails too.
 */
const isOrganizationRelease = (link) => {
  const url = new URL(link);
  let path;

  try {
    // `URL` resolves `..` and `%2e%2e` itself but leaves `..%2f` as it is.
    path = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }

  return url.host === 'github.com' && !path.split(/[/\\]/).includes('..') && ORGANIZATION_RELEASE_PATH.test(path);
};

/** Every link of an entry, with the field that holds it. */
const linksOf = (entry) =>
  [
    ...['sourceUrl', 'homepageUrl', 'manifestUrl'].map((field) => ({ field, link: entry[field] })),
    ...Object.entries(entry.releases).map(([channel, release]) => ({
      field: `releases.${channel}.tarballUrl`,
      link: release.tarballUrl,
      release: true,
    })),
  ].filter(({ link }) => link !== undefined);

/**
 * @param {EntryFile} file
 * @param {ServerChecks} server
 */
const checkEntry = ({ file, name, entry: raw }, server) => {
  const errors = [];
  const warnings = [];
  const problem = (field, message) => ({ file, message: `${field}: ${message}` });
  const parsed = server.registryEntrySchema.safeParse(raw);

  const capped = () =>
    capProblems(errors, (more) => ({ file, message: `${more} more problems in this entry are not shown` }));

  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      errors.push(problem(issue.path.join('.') || 'entry', issue.message));
    }

    return { errors: capped(), warnings };
  }

  const entry = parsed.data;

  for (const field of unknownFields(raw, entry)) {
    if (!REVIEW_FIELDS.has(field)) {
      errors.push(problem(field, 'is not a field of a registry entry; check its spelling'));
    }
  }

  if (server.RESERVED_PLUGIN_SLUGS.has(entry.slug)) {
    errors.push(problem('slug', `"${entry.slug}" is reserved; no plugin may use it`));
  }

  if (entry.slug !== name) {
    errors.push(problem('slug', `is "${entry.slug}", so the file must be named ${entry.slug}.json, not ${name}.json`));
  }

  for (const { field, link, release } of linksOf(entry)) {
    const url = new URL(link);

    if (url.protocol !== 'https:') {
      errors.push(problem(field, 'must be an https link'));
    }

    if (url.username !== '' || url.password !== '') {
      errors.push(problem(field, 'must not hold a user name or password'));
    }

    if (release && entry.official && !isOrganizationRelease(link)) {
      errors.push(
        problem(
          field,
          'an official entry needs a release download from BoardGamesEmpire on GitHub, like ' +
            'https://github.com/BoardGamesEmpire/<repository>/releases/download/<tag>/<file>',
        ),
      );
    }
  }

  // The badge shows for the entry, so without a release nothing would tie it
  // to the organization.
  if (entry.official && Object.keys(entry.releases).length === 0) {
    errors.push(problem('releases', 'an official entry needs at least one release'));
  }

  // A canonical version has no build metadata, so a hyphen marks a prerelease.
  if (entry.releases.stable?.version.includes('-')) {
    warnings.push(
      problem('releases.stable.version', 'is a prerelease on the stable release channel; did you mean beta?'),
    );
  }

  return { errors: capped(), warnings };
};

const describeSkip = (skip) => {
  if (skip.kind === 'entry') {
    return `a server would skip the entry ${skip.slug ?? `at position ${skip.position}`}: ${skip.issues.join('; ')}`;
  }

  if (skip.kind === 'release') {
    return `a server would skip the ${skip.channel} release of ${skip.slug}: ${skip.reason}`;
  }

  return `the slug ${skip.slug} is listed twice`;
};

/** The index as a server reads it. `reported` holds the slugs whose files already have an error. */
const checkIndex = (indexText, reported, server) => {
  const tooLarge = indexSizeProblems(indexText);

  // A server reads none of an index this large, so nothing else matters yet.
  if (tooLarge.length > 0) {
    return tooLarge;
  }

  const problem = (message) => ({ file: INDEX_FILE, message });
  let body;

  try {
    body = JSON.parse(indexText);
  } catch (error) {
    return [problem(`is not JSON: ${error.message}`)];
  }

  const parse = server.parseRegistryIndex(body);

  if (parse.kind === 'malformed') {
    return parse.issues.map((issue) => problem(`a server cannot read it: ${issue}`));
  }

  if (parse.kind === 'unsupported') {
    return [problem(`a server cannot read registrySchemaVersion ${parse.registrySchemaVersion}`)];
  }

  const errors = parse.skipped.filter((skip) => !reported.has(skip.slug)).map((skip) => problem(describeSkip(skip)));

  if (parse.index.slug !== OFFICIAL_REGISTRY_SLUG) {
    errors.push(problem(`slug: must be ${OFFICIAL_REGISTRY_SLUG}; change it in registry/manifest.json`));
  }

  return errors;
};

/**
 * @param {EntryFile[]} files
 * @param {string} indexText The index built from those files.
 * @param {ServerChecks} server
 * @returns {{ errors: Problem[], warnings: Problem[] }}
 */
export const checkEntries = (files, indexText, server) => {
  const results = files.map((file) => ({ file, ...checkEntry(file, server) }));
  const reported = new Set(results.filter(({ errors }) => errors.length > 0).map(({ file }) => file.entry.slug));

  return {
    errors: [...results.flatMap(({ errors }) => errors), ...checkIndex(indexText, reported, server)],
    warnings: results.flatMap(({ warnings }) => warnings),
  };
};

/**
 * The releases of an entry that hold the three strings a download needs, on a
 * release channel a server knows, each with the entry's category.
 */
const releasesOf = (entry, channels) => {
  if (!isObject(entry) || !isObject(entry.releases)) {
    return [];
  }

  return Object.entries(entry.releases).flatMap(([channel, release]) => {
    const { version, tarballUrl, sha256 } = isObject(release) ? release : {};

    return channels.includes(channel) && [version, tarballUrl, sha256].every((value) => typeof value === 'string')
      ? [{ category: entry.category, channel, version, tarballUrl, sha256 }]
      : [];
  });
};

/** What a release's artifact is checked against: its category, version, link and checksum. */
const artifactKey = ({ category, version, tarballUrl, sha256 }) =>
  JSON.stringify([category, version, tarballUrl, sha256]);

/** Each release the base index lists, by slug and release channel. An unreadable base index lists none. */
const releasesInBase = (baseIndexText, channels) => {
  let plugins;

  try {
    plugins = JSON.parse(baseIndexText ?? 'null')?.plugins;
  } catch {
    plugins = undefined;
  }

  return new Map(
    (Array.isArray(plugins) ? plugins : []).flatMap((entry) =>
      releasesOf(entry, channels).map((release) => [JSON.stringify([entry.slug, release.channel]), artifactKey(release)]),
    ),
  );
};

/**
 * The releases whose plugin artifact has to be downloaded: those the base
 * index does not list as they are now, or all of them when there is no base
 * index.
 *
 * @param {string | null} baseIndexText
 * @param {EntryFile[]} files
 * @param {readonly string[]} channels The release channels a server knows.
 * @returns {Release[]}
 */
export const releasesToCheck = (baseIndexText, files, channels) => {
  const before = releasesInBase(baseIndexText, channels);
  const changed = new Map();

  for (const { file, name, entry } of files) {
    const slug = typeof entry.slug === 'string' ? entry.slug : name;

    for (const release of releasesOf(entry, channels)) {
      if (before.get(JSON.stringify([slug, release.channel])) === artifactKey(release)) {
        continue;
      }

      const artifact = JSON.stringify([slug, artifactKey(release)]);

      if (!changed.has(artifact)) {
        changed.set(artifact, { file, slug, ...release });
      }
    }
  }

  return [...changed.values()];
};

/** GitHub's escaping for the text of a workflow command. */
const escapeData = (text) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

/** A property value also ends at `:` or `,`. */
const escapeProperty = (text) => escapeData(text).replaceAll(':', '%3A').replaceAll(',', '%2C');

/**
 * The workflow command that shows a problem on its file in a pull request.
 *
 * @param {'error' | 'warning'} level
 * @param {Problem} problem
 */
export const annotation = (level, problem) =>
  `::${level} file=${escapeProperty(problem.file)}::${escapeData(problem.message)}`;
