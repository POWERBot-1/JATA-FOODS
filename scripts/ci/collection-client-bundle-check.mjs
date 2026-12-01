import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Next must remove getServerSideProps-only imports and their database code.
export async function collectionClientBundleCheck() {
  const root = '.next/static';
  async function walk(dir) {
    const files = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) files.push(...await walk(path));
      else if (entry.name.endsWith('.js')) files.push(path);
    }
    return files;
  }
  const files = await walk(root);
  assert(files.some(path => path.includes('pages/collections/')), 'collection page client chunk missing');
  for (const path of files) {
    const text = await readFile(path, 'utf8');
    assert(!/database-not-configured\.invalid|Collection read capacity exhausted|jataCollectionPrisma|connectionTimeoutMillis/.test(text), `server-only collection implementation in client bundle ${path}`);
  }
  console.log('PASS: emitted client chunks exclude selected database and server-read implementation markers');
}
