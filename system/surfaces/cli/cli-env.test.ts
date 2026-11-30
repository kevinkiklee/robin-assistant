import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadCliEnv, loadsCliEnv } from './cli-env.ts';

describe('loadCliEnv', () => {
  it('loads the resolved user-data dir', () => {
    const seen: string[] = [];
    loadCliEnv({ resolve: () => '/fake/user-data', load: (d) => seen.push(d) });
    assert.deepEqual(seen, ['/fake/user-data']);
  });
  it('never throws when the dir cannot be resolved or loaded', () => {
    assert.doesNotThrow(() =>
      loadCliEnv({
        resolve: () => {
          throw new Error('no instance');
        },
      }),
    );
    assert.doesNotThrow(() =>
      loadCliEnv({
        resolve: () => '/fake',
        load: () => {
          throw new Error('unreadable');
        },
      }),
    );
  });
  it('main() loads secrets before dispatching any command', () => {
    const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    const body = src.slice(src.indexOf('async function main()'));
    const load = body.indexOf('if (loadsCliEnv(cmd)) loadCliEnv();');
    assert.ok(load > 0, 'main calls loadCliEnv() for every command loadsCliEnv allows');
    assert.ok(load < body.indexOf('switch (cmd)'), 'before the command switch');
  });
  it('daemon, secret and claude never load the secrets file; other commands do', () => {
    for (const cmd of ['daemon', 'secret', 'claude']) assert.equal(loadsCliEnv(cmd), false, cmd);
    for (const cmd of ['agent', 'recall', 'reindex', undefined])
      assert.equal(loadsCliEnv(cmd), true, String(cmd));
  });
});
