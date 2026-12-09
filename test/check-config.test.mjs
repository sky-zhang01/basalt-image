import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

// scripts/check-config.py runs inside the candidate image against the image's own serve/config.py. Here a stand-in
// package offers only the interface the script calls (it is not the upstream parser), so these tests cover the script's
// own decisions: which situations fail, and that a missing flag table is one of them.
const standIn = `
import json, subprocess

class Entry:
    def __init__(self, raw, engine):
        self.shared_words = [w for k, v in engine.items() for w in ("--" + k, str(v))]
        self.own_words = [w for k, v in raw.items() if k not in ("model", "alias", "max-running") for w in ("--" + k, str(v))]
        self.max_running = raw.get("max-running")

class Config:
    def __init__(self, raw):
        self.models = [Entry(m, raw.get("engine", {})) for m in raw["models"]]

def build_parser():
    return object()

def load_config_file(path, parser):
    with open(path, encoding="utf-8") as f:
        return Config(json.load(f))  # a broken file raises json.JSONDecodeError, a ValueError

def model_settings(parser, cli):
    config = load_config_file(cli[1], parser)
    return [(None, None, e.shared_words + e.own_words + (["--max-running", str(e.max_running)] if e.max_running else []), [])
            for e in config.models]

def engine_flags_of(engine_bin):
    try:
        run = subprocess.run([engine_bin, "--list-flags"], capture_output=True, text=True, timeout=30)
    except OSError:
        return None
    flags = {w for w in run.stdout.split() if w.startswith("--")}
    if run.returncode != 0 or not flags:
        raise ValueError(f"{engine_bin} does not list its flags (--list-flags): rebuild the engine")
    return flags

def check_engine_flags(words, known, where):
    for word in words:
        if known is not None and word.startswith("--") and word not in known:
            raise ValueError(f"{where}: {word} is not an engine flag")
`;

const goodFlags = ['--kv', '--max-context', '--max-running'];
const sample = {
  version: 2,
  engine: { 'max-context': 8192 },
  models: [{ model: 'a.basalt', 'max-running': 2, kv: 'int8' }, { model: 'b.basalt' }],
};

function engine(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function check(content, { flags = goodFlags, engineBin } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'basalt-check-test-'));
  try {
    mkdirSync(join(dir, 'serve'));
    writeFileSync(join(dir, 'serve', '__init__.py'), '');
    writeFileSync(join(dir, 'serve', 'config.py'), standIn);
    const file = join(dir, 'sample.json');
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    const bin = engineBin?.(dir) ?? engine(dir, 'basalt', `[ "$1" = "--list-flags" ] || exit 9\nprintf '%s\\n' ${flags.map((f) => `'${f}'`).join(' ')}`);
    const result = spawnSync('python3', [resolve('scripts/check-config.py'), file, bin], {
      encoding: 'utf8', timeout: 20000, env: { ...process.env, PYTHONPATH: dir },
    });
    assert.equal(result.signal, null, result.stderr);
    const lines = result.stdout.trim().split('\n');
    assert.equal(lines.length, 1, `one result line expected: ${result.stdout}${result.stderr}`);
    return { code: result.status, ...JSON.parse(lines[0]) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a sample whose flags the candidate lists passes', () => {
  const result = check(sample);
  assert.equal(result.code, 0);
  assert.equal(result.status, 'ok');
  assert.deepEqual([result.flags_listed, result.flags_checked, result.models], [3, 3, 2]);
});

test('a key the candidate does not list is rejected, by entry and by shared engine section', () => {
  const own = check({ ...sample, models: [{ model: 'a.basalt', parallel: 2 }] });
  assert.deepEqual([own.code, own.status], [1, 'key-rejected']);
  assert.match(own.reason, /models\[0\] own words: --parallel is not an engine flag/);
  const shared = check({ ...sample, engine: { parallel: 2 } });
  assert.deepEqual([shared.code, shared.status], [1, 'key-rejected']);
  assert.match(shared.reason, /models\[0\] shared words: --parallel is not an engine flag/);
});

test('--max-running is checked through the settings words, not only the entry words', () => {
  const result = check(sample, { flags: ['--kv', '--max-context'] });
  assert.deepEqual([result.code, result.status], [1, 'key-rejected']);
  assert.match(result.reason, /models\[0\] settings words: --max-running is not an engine flag/);
});

test('a missing, failing or empty flag table is its own failure and never lets a bad key through', () => {
  const bad = { ...sample, models: [{ model: 'a.basalt', parallel: 2 }] };
  const cases = {
    'no binary': () => join(tmpdir(), 'basalt-check-test-no-such-engine'),
    'non-zero exit': (dir) => engine(dir, 'fails', 'printf "%s\\n" --kv --max-context; exit 3'),
    'empty output': (dir) => engine(dir, 'empty', 'exit 0'),
  };
  for (const [name, engineBin] of Object.entries(cases)) {
    const result = check(bad, { engineBin });
    assert.deepEqual([result.code, result.status], [1, 'no-flag-table'], name);
  }
});

test('a sample that is not valid JSON is its own failure', () => {
  const result = check('{ "version": 2, ');
  assert.deepEqual([result.code, result.status], [1, 'sample-unparsable']);
  assert.match(result.reason, /sample\.json/);
});

test('a sample that gives the engine no flags checks nothing and fails', () => {
  const result = check({ version: 2, models: [{ model: 'a.basalt' }] });
  assert.deepEqual([result.code, result.status], [1, 'sample-empty']);
});

test('a candidate whose serve.config lacks what the check calls fails with a reason', () => {
  const dir = mkdtempSync(join(tmpdir(), 'basalt-check-test-'));
  try {
    mkdirSync(join(dir, 'serve'));
    writeFileSync(join(dir, 'serve', '__init__.py'), '');
    writeFileSync(join(dir, 'serve', 'config.py'), 'def build_parser():\n    return object()\n');
    const result = spawnSync('python3', [resolve('scripts/check-config.py'), join(dir, 'x.json'), '/bin/true'], {
      encoding: 'utf8', timeout: 20000, env: { ...process.env, PYTHONPATH: dir },
    });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).status, 'check-error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
