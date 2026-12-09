import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statfsSync } from 'node:fs';
import { availableParallelism, freemem, loadavg, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const image = 'ghcr.io/sky-zhang01/basalt';
const repository = 'sky-zhang01/basalt';
const mediaType = 'application/vnd.docker.distribution.manifest.v2+json';
const sha = /^[a-f0-9]{40}$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const checkDriver = fileURLToPath(new URL('./check-config.py', import.meta.url));
const checkSample = fileURLToPath(new URL('../config/basalt_config.sample.json', import.meta.url));
const actor = process.env.GITHUB_ACTOR;
const secret = process.env.GHCR_TOKEN;
if (process.env.GITHUB_REPOSITORY !== 'sky-zhang01/basalt-image' ||
    process.env.GITHUB_REF !== 'refs/heads/main' ||
    !['schedule', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME) || !actor || !secret) {
  throw new Error('publication requires the main branch, an authorized event, and a registry token');
}

const childEnv = { ...process.env };
delete childEnv.GHCR_TOKEN;
delete childEnv.GITHUB_TOKEN;
delete childEnv.GH_TOKEN;
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', env: childEnv, stdio: ['pipe', 'pipe', 'inherit'], ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed with status ${result.status}`);
  return (result.stdout || '').trim();
}
async function request(url, options = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(30000) });
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
}
async function registryToken(authenticated) {
  const url = new URL('https://ghcr.io/token');
  url.searchParams.set('service', 'ghcr.io');
  url.searchParams.set('scope', `repository:${repository}:pull`);
  const headers = authenticated ? { authorization: `Basic ${Buffer.from(`${actor}:${secret}`).toString('base64')}` } : {};
  const response = await request(url, { headers });
  if (!response.ok) throw new Error(`registry token request returned HTTP ${response.status}`);
  const data = await response.json();
  if (typeof data.token !== 'string' || !data.token) throw new Error('registry returned no token');
  return data.token;
}
async function manifest(tag, token) {
  const response = await request(`https://ghcr.io/v2/${repository}/manifests/${tag}`, {
    headers: { authorization: `Bearer ${token}`, accept: mediaType },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`registry manifest request returned HTTP ${response.status}`);
  const digest = response.headers.get('docker-content-digest');
  const body = await response.json();
  if (!digestPattern.test(digest || '') || body.mediaType !== mediaType) {
    throw new Error('registry manifest is not a Docker v2 manifest with a digest');
  }
  return digest;
}

// Before anything is pushed, the candidate's own parser and engine flag table must accept the public sample config.
// Anything short of a clear "ok" stops the publication: the reason goes to the log and the job summary.
function recordCheck(title, detail, failed) {
  const escaped = detail.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  if (failed) console.error(`::error title=${title}::${escaped}`);
  else console.log(`${title}: ${detail}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${title}\n\n${detail.replace(/`/g, "'")}\n\n`);
  }
}
function checkCandidate(candidate, tag) {
  const result = spawnSync('docker', ['run', '--rm', '--pull', 'never', '--network', 'none',
    '--entrypoint', '/opt/basalt/.venv/bin/python', '--workdir', '/opt/basalt', '--env', 'PYTHONPATH=/opt/basalt',
    '--mount', `type=bind,src=${checkDriver},dst=/check/check-config.py,readonly`,
    '--mount', `type=bind,src=${checkSample},dst=/check/sample.json,readonly`,
    candidate, '/check/check-config.py', '/check/sample.json', '/opt/basalt/bin/basalt'], {
    encoding: 'utf8', env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000,
  });
  let outcome;
  if (result.error) {
    outcome = { status: 'check-did-not-finish', reason: result.error.message };
  } else {
    try {
      outcome = JSON.parse((result.stdout || '').trim().split('\n').at(-1));
    } catch {
      outcome = undefined;
    }
    if (typeof outcome?.status !== 'string' || typeof outcome.reason !== 'string') {
      const lines = (result.stderr || '').trim().split('\n').filter(Boolean).slice(-5).join(' | ');
      outcome = { status: 'check-did-not-finish', reason: `exit status ${result.status} and no readable result${lines ? `: ${lines}` : ''}` };
    } else if (outcome.status === 'ok' && result.status !== 0) {
      outcome = { status: 'check-did-not-finish', reason: `reported ok but exited with status ${result.status}` };
    }
  }
  if (outcome.status !== 'ok') {
    const detail = `The candidate image failed the sample config check (${outcome.status}): ${outcome.reason}. ` +
      `Nothing was pushed: neither latest nor ${tag}.`;
    recordCheck('Publication blocked', detail, true);
    throw new Error(`candidate image failed the sample config check (${outcome.status})`);
  }
  recordCheck('Sample config check passed', `${outcome.flags_checked} engine flags checked across ${outcome.models} models against ${outcome.flags_listed} listed by the candidate.`, false);
}

const releaseResponse = await request('https://api.github.com/repos/jesdga95/basalt/releases/latest', {
  headers: { accept: 'application/vnd.github+json', 'user-agent': 'basalt-image', authorization: `Bearer ${secret}` },
});
if (!releaseResponse.ok) throw new Error(`upstream release request returned HTTP ${releaseResponse.status}`);
const { tag_name: tag } = await releaseResponse.json();
if (typeof tag !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) {
  throw new Error('upstream release tag is not a valid image tag');
}
const refs = run('git', ['ls-remote', 'https://github.com/jesdga95/basalt.git', `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
const entries = new Map(refs.split('\n').filter(Boolean).map((line) => {
  const [hash, ref] = line.split(/\s+/);
  return [ref, hash];
}));
const commit = entries.get(`refs/tags/${tag}^{}`) || entries.get(`refs/tags/${tag}`);
if (!sha.test(commit || '')) throw new Error('could not resolve upstream tag to a commit');
console.log(`Upstream ${tag} commit ${commit}`);

const authenticatedToken = await registryToken(true);
const existing = await manifest(tag, authenticatedToken);
if (existing) {
  const anonymousToken = await registryToken(false);
  if (await manifest(tag, anonymousToken) !== existing || await manifest('latest', anonymousToken) !== existing) {
    throw new Error('existing version and latest are not anonymously readable as the same artifact');
  }
  console.log(`${image}:${tag} already exists; no build needed`);
  process.exit(0);
}

const work = mkdtempSync(join(tmpdir(), 'basalt-build-'));
const source = join(work, 'upstream');
const local = 'basalt-build:release';
childEnv.DOCKER_CONFIG = join(work, 'docker-config');
mkdirSync(childEnv.DOCKER_CONFIG);
try {
  run('git', ['clone', '--depth', '1', '--branch', tag, 'https://github.com/jesdga95/basalt.git', source]);
  if (run('git', ['-C', source, 'rev-parse', 'HEAD']) !== commit) throw new Error('upstream tag moved during checkout');
  const fs = statfsSync(work);
  console.log(`Runner CPUs=${availableParallelism()} memory_total=${totalmem()} memory_free=${freemem()} disk_available=${fs.bavail * fs.bsize} load=${loadavg().join(',')}`);
  const start = Date.now();
  run('docker', ['buildx', 'build', '--platform=linux/amd64', '--pull', '--load', '--provenance=false', '--sbom=false',
    '--label', 'org.opencontainers.image.source=https://github.com/sky-zhang01/basalt-image', '--tag', local, source], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  console.log(`Build seconds=${Math.round((Date.now() - start) / 1000)} image_bytes=${run('docker', ['image', 'inspect', local, '--format', '{{.Size}}'])} load=${loadavg().join(',')}`);
  const descriptor = JSON.parse(run('docker', ['image', 'inspect', local, '--format', '{{json .Descriptor}}']));
  if (descriptor?.mediaType !== mediaType) throw new Error('local image is not a Docker v2 manifest');
  checkCandidate(local, tag);
  run('docker', ['login', 'ghcr.io', '-u', actor, '--password-stdin'], { input: secret });
  // Publish the version marker last, after checking that latest is public.
  run('docker', ['tag', local, `${image}:latest`]);
  run('docker', ['push', `${image}:latest`]);
  const anonymousToken = await registryToken(false);
  const latest = await manifest('latest', anonymousToken);
  if (!latest) throw new Error('latest is not anonymously readable');
  run('docker', ['tag', local, `${image}:${tag}`]);
  run('docker', ['push', `${image}:${tag}`]);
  const version = await manifest(tag, anonymousToken);
  if (!latest || latest !== version) throw new Error('anonymous version and latest manifest digests differ');
  console.log(`Anonymous Docker v2 manifest verified: ${image}@${version}`);
} finally {
  for (const ref of [local, `${image}:latest`, `${image}:${tag}`]) {
    spawnSync('docker', ['image', 'rm', ref], { env: childEnv, stdio: 'ignore' });
  }
  rmSync(work, { recursive: true, force: true });
}
