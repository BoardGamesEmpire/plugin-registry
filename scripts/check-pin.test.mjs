import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkPin } from './check-pin.mjs';

const sha = '4162004070bbf1f5eb65dead327cb9f27d616f09';

/** A comparison that answers `status`, and records the commits it was asked about. */
const comparing = (status) => {
  const asked = [];

  return {
    asked,
    compare: async (commit) => {
      asked.push(commit);
      return status;
    },
  };
};

describe('checkPin', () => {
  for (const status of ['identical', 'behind']) {
    test(`returns the commit when it is ${status} on the backend's master`, async () => {
      const { asked, compare } = comparing(status);

      assert.equal(await checkPin(`${sha}\n`, compare), sha);
      assert.deepEqual(asked, [sha]);
    });
  }

  // `ahead` and `diverged` are what a fork's commit gives. Anything unknown is refused too.
  for (const status of ['ahead', 'diverged', undefined]) {
    test(`refuses a commit whose status is ${status}`, async () => {
      await assert.rejects(checkPin(`${sha}\n`, comparing(status).compare), /isn't on the backend's master/);
    });
  }

  const notACommit = {
    'a branch name': 'master\n',
    'a short SHA': '4162004\n',
    'capital letters': `${sha.toUpperCase()}\n`,
    'a second line': `${sha}\n${sha}\n`,
    'an empty second line': `${sha}\n\n`,
    'other text on the line': `${sha} master\n`,
    nothing: '',
  };

  for (const [name, text] of Object.entries(notACommit)) {
    test(`refuses ${name} without asking GitHub`, async () => {
      const { asked, compare } = comparing('identical');

      await assert.rejects(checkPin(text, compare), /40 lowercase hex characters/);
      assert.deepEqual(asked, []);
    });
  }
});
