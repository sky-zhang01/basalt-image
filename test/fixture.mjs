import { createRequire, syncBuiltinESMExports } from 'node:module';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const childProcess = require('node:child_process');
const digest = `sha256:${'a'.repeat(64)}`;
const commit = 'b'.repeat(40);
const published = new Set();
let tokenRequests = 0;
const record = (event) => appendFileSync(process.env.TEST_LOG, JSON.stringify(event) + '\n');

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  if (url.hostname === 'api.github.com') {
    return Response.json({ tag_name: 'v0.6.0' });
  }
  if (url.pathname === '/token') {
    tokenRequests++;
    if (process.env.TEST_REGISTRY === 'timeout-once' && tokenRequests === 2) {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('write ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
    }
    if (process.env.TEST_REGISTRY === 'network') throw new Error('network unavailable');
    if (process.env.TEST_REGISTRY === 'auth') return new Response(null, { status: 401 });
    return Response.json({ token: 'registry-test-token' });
  }
  if (process.env.TEST_REGISTRY === 'manifest-network') throw new Error('network unavailable');
  if (process.env.TEST_REGISTRY === 'manifest-auth') return new Response(null, { status: 403 });
  const tag = url.pathname.split('/').at(-1);
  const exists = process.env.TEST_REGISTRY === 'exists' || published.has(tag);
  if (!exists) return new Response(null, { status: 404 });
  return Response.json(
    { mediaType: 'application/vnd.docker.distribution.manifest.v2+json' },
    { headers: { 'docker-content-digest': digest } },
  );
};

childProcess.spawnSync = (command, args, options = {}) => {
  record({ command, args, leaked: Boolean(options.env?.GHCR_TOKEN), loginInput: command === 'docker' && args[0] === 'login' ? options.input === 'test-secret' : undefined });
  if (command === 'git' && args[0] === 'ls-remote') {
    return { status: 0, stdout: `${'c'.repeat(40)}\trefs/tags/v0.6.0\n${commit}\trefs/tags/v0.6.0^{}\n` };
  }
  if (command === 'git' && args[0] === 'clone') {
    mkdirSync(args.at(-1), { recursive: true });
    writeFileSync(`${args.at(-1)}/Dockerfile`, 'upstream Dockerfile\n');
  }
  if (command === 'git' && args.includes('rev-parse')) return { status: 0, stdout: `${commit}\n` };
  if (command === 'docker' && args[0] === 'push') published.add(args[1].split(':').at(-1));
  if (command === 'docker' && args[0] === 'run') {
    const outcomes = {
      ok: { status: 0, stdout: `${JSON.stringify({ status: 'ok', reason: 'accepted', flags_listed: 144, flags_checked: 6, models: 2 })}\n` },
      rejected: { status: 1, stdout: `${JSON.stringify({ status: 'key-rejected', reason: 'models[0] own words: --parallel is not an engine flag' })}\n` },
      'no-flags': { status: 1, stdout: `${JSON.stringify({ status: 'no-flag-table', reason: 'basalt does not list its flags (--list-flags): rebuild the engine' })}\n` },
      unparsable: { status: 1, stdout: `${JSON.stringify({ status: 'sample-unparsable', reason: 'sample.json: not valid JSON: Expecting value' })}\n` },
      crash: { status: 1, stdout: '', stderr: 'Traceback (most recent call last):\nImportError: no such module\n' },
      garbled: { status: 0, stdout: 'accepted\n' },
      'ok-but-failed': { status: 1, stdout: `${JSON.stringify({ status: 'ok', reason: 'accepted' })}\n` },
      timeout: { status: null, error: Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' }) },
    };
    return { stderr: '', ...outcomes[process.env.TEST_CHECK || 'ok'] };
  }
  if (command === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
    return { status: 0, stdout: args.at(-1).includes('Descriptor')
      ? JSON.stringify({ mediaType: process.env.TEST_REGISTRY === 'oci'
        ? 'application/vnd.oci.image.manifest.v1+json'
        : 'application/vnd.docker.distribution.manifest.v2+json' })
      : '123456\n' };
  }
  return { status: 0, stdout: '' };
};
syncBuiltinESMExports();
