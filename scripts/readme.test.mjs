import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderIndex } from './build-index.mjs';
import { checkEntries } from './check-entries.mjs';
import { loadServerChecks } from './server-checks.mjs';

const backend = process.env.BGE_BACKEND_DIR ?? fileURLToPath(new URL('../backend', import.meta.url));

test('passes the example entry in the README, which plugin authors copy', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const entry = JSON.parse(/^```json\n([\s\S]*?)^```$/m.exec(readme)?.[1] ?? 'null');

  assert.notEqual(entry, null, 'the README has no json block');
  assert.equal(entry.category, 'data-gateway');
  const server = await loadServerChecks(backend);
  const file = { file: `registry/plugins/${entry.slug}.json`, name: entry.slug, entry };
  const index = renderIndex({ registrySchemaVersion: 1, slug: 'bge-official', name: 'Test registry' }, [file]);

  assert.deepEqual(checkEntries([file], index, server), { errors: [], warnings: [] });
});
