#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { zipPath } from './zip.js';

const HELP = `Usage: codepusher <command> [options]

Setup
  login <server-url> --key <access-key>   Save the server address and access key
  logout                                  Forget the saved login

Apps and deployments
  app ls
  app add <name>                          Also creates Staging and Production
  app rm <name>
  deployment ls <app>                     Deployment keys and latest releases
  deployment add <app> <name>
  deployment rm <app> <name>
  deployment history <app> <name>

Releases
  release <app> <path> -t <range>         Zip a folder or file and release it
  release-react <app> <ios|android> -t <range>
                                          Bundle a React Native app and release it
  patch <app> <deployment>                Change the latest release, or the one given with -l
  promote <app> <from> <to>               Copy a release to another deployment
  rollback <app> <deployment>             Disable the latest release and bring back an older one

Access keys
  key ls
  key add <name>                          Prints the new key once
  key rm <name>

Options
  -t, --target <range>        Binary versions the release is for, like 1.2.0 or ^1.2.0
  -d, --deployment <name>     Deployment to release to (default: Staging)
  -m, --description <text>    Release notes the app can show
  -r, --rollout <percent>     Share of devices that get the release (default: 100)
  -l, --label <label>         Release to act on, like v3
      --mandatory             Mark the update as required (--no-mandatory to undo)
      --disabled              Stop serving a release (--no-disabled to serve it again)
      --entry <file>          JavaScript entry file for release-react
      --key <access-key>      Access key for login

CODEPUSHER_SERVER and CODEPUSHER_ACCESS_KEY override the saved login, which is handy in CI.`;

const configFile = process.env.CODEPUSHER_CONFIG ?? path.join(homedir(), '.codepusher.json');

function loadLogin() {
  const saved = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {};
  const server = process.env.CODEPUSHER_SERVER ?? saved.server;
  const accessKey = process.env.CODEPUSHER_ACCESS_KEY ?? saved.accessKey;
  if (!server || !accessKey) throw new Error('Not logged in. Run: codepusher login <server-url> --key <access-key>');
  return { server, accessKey };
}

async function api(method, route, body, login = loadLogin()) {
  const raw = Buffer.isBuffer(body);
  let res;
  try {
    res = await fetch(`${login.server.replace(/\/+$/, '')}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${login.accessKey}`,
        ...(body === undefined ? {} : { 'content-type': raw ? 'application/zip' : 'application/json' }),
      },
      body: raw || body === undefined ? body : JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`Couldn't reach ${login.server} (${err.cause?.code ?? err.message})`);
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Server answered ${res.status}`);
  return data;
}

function table(rows, columns) {
  if (rows.length === 0) return console.log('(none)');
  const cells = [columns.map(([title]) => title), ...rows.map((row) => columns.map(([, get]) => String(get(row) ?? '')))];
  const widths = columns.map((_, i) => Math.max(...cells.map((line) => line[i].length)));
  for (const line of cells) console.log(line.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd());
}

const RELEASE_COLUMNS = [
  ['LABEL', (r) => r.label],
  ['TARGET', (r) => r.appVersion],
  ['ROLLOUT', (r) => `${r.rollout}%`],
  ['MANDATORY', (r) => (r.mandatory ? 'yes' : '')],
  ['DISABLED', (r) => (r.disabled ? 'yes' : '')],
  ['DOWNLOADS', (r) => r.metrics.downloads],
  ['INSTALLS', (r) => r.metrics.installs],
  ['FAILURES', (r) => r.metrics.failures],
  ['CREATED', (r) => r.createdAt],
  ['SOURCE', (r) => r.source],
  ['DESCRIPTION', (r) => r.description],
];

function printRelease(r) {
  console.log(`Released ${r.label} (${r.appVersion}, ${r.rollout}% rollout${r.mandatory ? ', mandatory' : ''}). Package ${r.packageHash.slice(0, 12)}, ${r.size} bytes.`);
}

function need(value, usage) {
  if (value === undefined) throw new Error(`Usage: codepusher ${usage}`);
  return value;
}

const seg = encodeURIComponent;

async function upload(app, deployment, zip, opts) {
  const query = new URLSearchParams({ appVersion: need(opts.target, 'release ... --target <range>') });
  if (opts.description) query.set('description', opts.description);
  if (opts.mandatory) query.set('mandatory', 'true');
  if (opts.rollout) query.set('rollout', opts.rollout);
  printRelease(await api('POST', `/v1/apps/${seg(app)}/deployments/${seg(deployment)}/releases?${query}`, zip));
}

// npx is a .cmd file on Windows, and Node only runs those through a shell.
function run(command, args) {
  const windows = process.platform === 'win32';
  const result = spawnSync(command, windows ? args.map((a) => `"${a}"`) : args, { stdio: 'inherit', shell: windows });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed`);
}

async function releaseReact(app, platform, opts) {
  if (platform !== 'ios' && platform !== 'android') throw new Error('Platform must be ios or android');
  // The SDK looks for these names inside the package, the same names React Native uses.
  const bundle = platform === 'ios' ? 'main.jsbundle' : 'index.android.bundle';
  const entry = opts.entry ?? (existsSync(`index.${platform}.js`) ? `index.${platform}.js` : 'index.js');
  const out = mkdtempSync(path.join(tmpdir(), 'codepusher-'));
  try {
    run('npx', [
      'react-native', 'bundle',
      '--platform', platform,
      '--dev', 'false',
      '--entry-file', entry,
      '--bundle-output', path.join(out, bundle),
      '--assets-dest', out,
    ]);
    await upload(app, opts.deployment, zipPath(out), opts);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

async function main(argv) {
  const { values: opts, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    allowNegative: true,
    options: {
      key: { type: 'string' },
      target: { type: 'string', short: 't' },
      deployment: { type: 'string', short: 'd', default: 'Staging' },
      description: { type: 'string', short: 'm' },
      rollout: { type: 'string', short: 'r' },
      label: { type: 'string', short: 'l' },
      mandatory: { type: 'boolean' },
      disabled: { type: 'boolean' },
      entry: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, a, b, c] = positionals;
  if (!command || opts.help) return console.log(HELP);
  const rollout = opts.rollout === undefined ? undefined : Number(opts.rollout);

  switch (`${command} ${command === 'app' || command === 'deployment' || command === 'key' ? a : ''}`.trim()) {
    case 'login': {
      const login = { server: need(a, 'login <server-url> --key <access-key>'), accessKey: need(opts.key, 'login <server-url> --key <access-key>') };
      await api('GET', '/v1/apps', undefined, login);
      writeFileSync(configFile, JSON.stringify(login, null, 2), { mode: 0o600 });
      return console.log(`Logged in to ${login.server}`);
    }
    case 'logout':
      rmSync(configFile, { force: true });
      return console.log('Logged out');

    case 'app ls':
      return table(await api('GET', '/v1/apps'), [['NAME', (x) => x.name], ['CREATED', (x) => x.createdAt]]);
    case 'app add': {
      const created = await api('POST', '/v1/apps', { name: need(b, 'app add <name>') });
      console.log(`Created app ${created.name}. Deployment keys:`);
      return table(created.deployments, [['DEPLOYMENT', (d) => d.name], ['KEY', (d) => d.key]]);
    }
    case 'app rm':
      await api('DELETE', `/v1/apps/${seg(need(b, 'app rm <name>'))}`);
      return console.log(`Deleted app ${b}`);

    case 'deployment ls':
      return table(await api('GET', `/v1/apps/${seg(need(b, 'deployment ls <app>'))}/deployments`), [
        ['NAME', (d) => d.name],
        ['KEY', (d) => d.key],
        ['LATEST', (d) => d.latestRelease?.label ?? '-'],
        ['TARGET', (d) => d.latestRelease?.appVersion],
        ['ROLLOUT', (d) => d.latestRelease && `${d.latestRelease.rollout}%`],
        ['INSTALLS', (d) => d.latestRelease?.metrics.installs],
        ['FAILURES', (d) => d.latestRelease?.metrics.failures],
      ]);
    case 'deployment add': {
      const created = await api('POST', `/v1/apps/${seg(need(b, 'deployment add <app> <name>'))}/deployments`, { name: need(c, 'deployment add <app> <name>') });
      return console.log(`Created deployment ${created.name} with key ${created.key}`);
    }
    case 'deployment rm':
      await api('DELETE', `/v1/apps/${seg(need(b, 'deployment rm <app> <name>'))}/deployments/${seg(need(c, 'deployment rm <app> <name>'))}`);
      return console.log(`Deleted deployment ${c}`);
    case 'deployment history':
      return table(
        await api('GET', `/v1/apps/${seg(need(b, 'deployment history <app> <name>'))}/deployments/${seg(need(c, 'deployment history <app> <name>'))}/releases`),
        RELEASE_COLUMNS,
      );

    case 'release':
      return upload(need(a, 'release <app> <path> --target <range>'), opts.deployment, zipPath(need(b, 'release <app> <path> --target <range>')), opts);
    case 'release-react':
      return releaseReact(need(a, 'release-react <app> <ios|android> --target <range>'), need(b, 'release-react <app> <ios|android> --target <range>'), opts);

    case 'patch': {
      const usage = 'patch <app> <deployment> [options]';
      const changes = { rollout, mandatory: opts.mandatory, disabled: opts.disabled, description: opts.description, appVersion: opts.target };
      const r = await api('PATCH', `/v1/apps/${seg(need(a, usage))}/deployments/${seg(need(b, usage))}/releases/${seg(opts.label ?? 'latest')}`, changes);
      console.log(`Updated ${r.label}:`);
      return table([r], RELEASE_COLUMNS.slice(0, 5));
    }
    case 'promote': {
      const usage = 'promote <app> <from> <to>';
      const body = { to: need(c, usage), label: opts.label, rollout, mandatory: opts.mandatory, description: opts.description, appVersion: opts.target };
      const r = await api('POST', `/v1/apps/${seg(need(a, usage))}/deployments/${seg(need(b, usage))}/promote`, body);
      return console.log(`Promoted to ${c} as ${r.label} (${r.source})`);
    }
    case 'rollback': {
      const usage = 'rollback <app> <deployment>';
      const r = await api('POST', `/v1/apps/${seg(need(a, usage))}/deployments/${seg(need(b, usage))}/rollback`, { label: opts.label });
      return console.log(`Rolled back. ${r.label} is a copy of ${r.source.replace('rollback to ', '')}.`);
    }

    case 'key ls':
      return table(await api('GET', '/v1/access-keys'), [['NAME', (k) => k.name], ['CREATED', (k) => k.createdAt]]);
    case 'key add': {
      const created = await api('POST', '/v1/access-keys', { name: need(b, 'key add <name>') });
      return console.log(`Created key ${created.name}. Copy it now, because it won't be shown again:\n${created.key}`);
    }
    case 'key rm':
      await api('DELETE', `/v1/access-keys/${seg(need(b, 'key rm <name>'))}`);
      return console.log(`Deleted key ${b}`);

    default:
      throw new Error(`Unknown command "${positionals.join(' ')}". Run codepusher --help to see the commands.`);
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`error: ${err.message}`);
  process.exit(1);
});
