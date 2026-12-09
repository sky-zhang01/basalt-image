import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

function run(mode, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'basalt-workflow-test-'));
  try {
    const log = join(dir, 'calls.jsonl');
    const summary = join(dir, 'summary.md');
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
        GITHUB_STEP_SUMMARY: summary,
        ...extraEnv,
      },
    });
    let calls = [];
    try { calls = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    let summaryText = '';
    try { summaryText = readFileSync(summary, 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return { result, calls, summaryText };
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

const pushes = (calls) => calls.filter((c) => c.command === 'docker' && c.args[0] === 'push');
const isCheck = (c) => c.command === 'docker' && c.args[0] === 'run';

test('the candidate runs the sample config check after the build and before the login and the first push', () => {
  const { result, calls, summaryText } = run('missing');
  assert.equal(result.status, 0, result.stderr);
  const steps = calls.filter((c) => c.command === 'docker').map((c) => c.args[0] === 'tag' ? `tag ${c.args[2].split(':').at(-1)}` : c.args[0]);
  assert.deepEqual(steps.filter((step) => !['image', 'rm'].includes(step)), [
    'buildx', 'run', 'login', 'tag latest', 'push', 'tag v0.6.0', 'push',
  ]);
  const check = calls.find(isCheck);
  assert.deepEqual(check.args.slice(-4), ['basalt-build:release', '/check/check-config.py', '/check/sample.json', '/opt/basalt/bin/basalt']);
  assert.ok(check.args.includes('/opt/basalt/.venv/bin/python'));
  assert.ok(check.args.includes('--network') && check.args.includes('--pull'));
  assert.ok(check.args.some((a) => /^type=bind,src=.*scripts\/check-config\.py,dst=\/check\/check-config\.py,readonly$/.test(a)));
  assert.ok(check.args.some((a) => /^type=bind,src=.*config\/basalt_config\.sample\.json,dst=\/check\/sample\.json,readonly$/.test(a)));
  assert.equal(check.leaked, false);
  assert.match(summaryText, /Sample config check passed/);
});

const failures = {
  rejected: /key-rejected\): models\[0\] own words: --parallel is not an engine flag/,
  'no-flags': /no-flag-table\): basalt does not list its flags/,
  unparsable: /sample-unparsable\): sample\.json: not valid JSON/,
  crash: /check-did-not-finish\): exit status 1 and no readable result: Traceback .* \| ImportError: no such module/,
  garbled: /check-did-not-finish\): exit status 0 and no readable result/,
  'ok-but-failed': /check-did-not-finish\): reported ok but exited with status 1/,
  timeout: /check-did-not-finish\): spawnSync docker ETIMEDOUT/,
};
for (const [check, reason] of Object.entries(failures)) {
  test(`a failed sample config check (${check}) pushes nothing and says why`, () => {
    const { result, calls, summaryText } = run('missing', { TEST_CHECK: check });
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.ok(calls.some(isCheck));
    assert.deepEqual(pushes(calls), []);
    assert.ok(calls.every((c) => c.command !== 'docker' || !['login', 'tag'].includes(c.args[0])));
    assert.match(result.stderr, /::error title=Publication blocked::/);
    assert.match(result.stderr, reason);
    assert.match(result.stderr, /Nothing was pushed: neither latest nor v0\.6\.0/);
    assert.match(summaryText, /### Publication blocked/);
    assert.match(summaryText, reason);
  });
}

test('an existing release skips the sample config check as well', () => {
  const { result, calls } = run('exists', { TEST_CHECK: 'rejected' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!calls.some(isCheck));
});
