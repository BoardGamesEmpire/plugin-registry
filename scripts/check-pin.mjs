/**
 * Checks `backend-commit` before CI checks out and runs that backend commit
 * (BoardGamesEmpire/backend#1098). GitHub serves a fork's commits through the
 * parent repository, so a commit that is not on the backend's `master` is
 * refused.
 */
import { appendFile, readFile } from 'node:fs/promises';
import { isMain, printable } from './build-index.mjs';

const COMPARE = 'https://api.github.com/repos/BoardGamesEmpire/backend/compare/master...';

/** `identical`: the tip of `master`. `behind`: an earlier commit of it. */
const ON_MASTER = new Set(['identical', 'behind']);

/**
 * @param {string} text The content of `backend-commit`.
 * @param {(sha: string) => Promise<string>} compareStatus How the commit
 *   compares with the backend's `master`.
 * @returns {Promise<string>} The commit.
 */
export const checkPin = async (text, compareStatus) => {
  const sha = /^([0-9a-f]{40})\n?$/.exec(text)?.[1];

  if (sha === undefined) {
    throw new Error('backend-commit must hold one commit: 40 lowercase hex characters and nothing else.');
  }

  const status = await compareStatus(sha);

  if (!ON_MASTER.has(status)) {
    throw new Error(`backend-commit ${sha} isn't on the backend's master (GitHub says "${status}").`);
  }

  return sha;
};

const compareWithMaster = async (sha) => {
  const token = process.env.GITHUB_TOKEN;
  const response = await fetch(`${COMPARE}${sha}?per_page=1`, {
    headers: {
      accept: 'application/vnd.github+json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status} when asked to compare ${sha} with the backend's master.`);
  }

  return (await response.json()).status;
};

if (isMain(import.meta.url)) {
  try {
    const text = await readFile(new URL('../backend-commit', import.meta.url), 'utf8');
    const sha = await checkPin(text, compareWithMaster);

    if (process.env.GITHUB_OUTPUT) {
      await appendFile(process.env.GITHUB_OUTPUT, `sha=${sha}\n`);
    }

    console.log(`backend-commit ${sha} is on the backend's master`);
  } catch (error) {
    console.error(`error ${printable(error.message)}`);
    process.exitCode = 1;
  }
}
