import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

function run(mode) {
  const dir = mkdtempSync(join(tmpdir(), 'basalt-workflow-test-'));
  try {
    const log = join(dir, 'calls.jsonl');
    const result = spawnSync(process.execPath, ['scripts/publish.mjs'], {
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        NODE_OPTIONS: `--import=${resolve('test/fixture.mjs')}`,
        GITHUB_REPOSITORY: 'sky-zhang01/basalt-image',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_ACTOR: 'sky-zhang01',
        GHCR_TOKEN: 'test-secret',
        TEST_REGISTRY: mode,
        TEST_LOG: log,
      },
    });
    let calls = [];
    try { calls = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return { result, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a missing release builds upstream and pushes latest and the release tag', () => {
  const { result, calls } = run('missing');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls.some((c) => c.command === 'docker' && c.args[0] === 'buildx'));
  assert.deepEqual(calls.filter((c) => c.command === 'docker' && c.args[0] === 'push').map((c) => c.args[1]), [
    'ghcr.io/sky-zhang01/basalt:latest', 'ghcr.io/sky-zhang01/basalt:v0.6.0',
  ]);
  assert.ok(calls.some((c) => c.command === 'git' && c.args[0] === 'clone' && c.args.includes('v0.6.0')));
  assert.ok(calls.some((c) => c.loginInput === true));
  assert.ok(calls.every((c) => !c.leaked));
});

test('an existing release skips build and push', () => {
  const { result, calls } = run('exists');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls.every((c) => c.command !== 'docker'));
});

test('an OCI image descriptor is rejected before publication', () => {
  const { result, calls } = run('oci');
  assert.notEqual(result.status, 0);
  assert.ok(calls.some((c) => c.command === 'docker' && c.args[0] === 'buildx'));
  assert.ok(calls.every((c) => c.command !== 'docker' || c.args[0] !== 'push'));
});

test('a transient ETIMEDOUT during the registry check is retried before publishing the version tag', () => {
  const { result, calls } = run('timeout-once');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls.filter((c) => c.command === 'docker' && c.args[0] === 'push').map((c) => c.args[1]), [
    'ghcr.io/sky-zhang01/basalt:latest', 'ghcr.io/sky-zhang01/basalt:v0.6.0',
  ]);
});

for (const mode of ['auth', 'network', 'manifest-auth', 'manifest-network']) {
  test(`a registry ${mode} error fails without building`, () => {
    const { result, calls } = run(mode);
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.ok(calls.every((c) => c.command !== 'docker'));
  });
}
