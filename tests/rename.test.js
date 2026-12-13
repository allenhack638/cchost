import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import keychain from '../lib/keychain.js';
import rename from '../lib/rename.js';
import profiles from '../lib/profiles.js';
import pins from '../lib/pins.js';
import doctor from '../lib/doctor.js';
import cli from '../lib/cli/index.js';
import ccforward from '../lib/ccforward.js';
import actions from '../lib/actions.js';

const isWin = process.platform === 'win32';
const FAKE = path.join(__dirname, 'helpers', 'fake-security.cjs');
const TOKEN = 'sk-ant-ort01-RRRRsecretRRRR';
const ENV_KEYS = ['PATH', 'CCHOST_KEYCHAIN', 'FAKE_SEC_STORE', 'FAKE_SEC_LOG', 'FAKE_SEC_FAULTS', 'CCHOST_SECURITY_BIN', 'CLAUDE_CONFIG_DIR'];

let home;
let realHomedir;
let saved;
const none = async () => [];
const mac = { platform: 'darwin', live: none };
const linux = { platform: 'linux', live: none };

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-rename-')));
  realHomedir = os.homedir;
  os.homedir = () => home;
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'security'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
  process.env.CCHOST_SECURITY_BIN = path.join(bin, 'security');
  process.env.CCHOST_KEYCHAIN = path.join(home, 't.keychain-db');
  process.env.FAKE_SEC_STORE = path.join(home, 'keychain.json');
  process.env.FAKE_SEC_LOG = path.join(home, 'security.log');
  delete process.env.FAKE_SEC_FAULTS;
  delete process.env.CLAUDE_CONFIG_DIR;
});

afterEach(() => {
  os.homedir = realHomedir;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

const dirOf = (name) => path.join(home, '.claude-profiles', name);
const svc = (name) => keychain.serviceFor(dirOf(name));
const items = () => (fs.existsSync(process.env.FAKE_SEC_STORE) ? JSON.parse(fs.readFileSync(process.env.FAKE_SEC_STORE, 'utf8')) : {});
const putItems = (d) => fs.writeFileSync(process.env.FAKE_SEC_STORE, JSON.stringify(d));
const faults = (f) => { process.env.FAKE_SEC_FAULTS = JSON.stringify(f); };
const argvLog = () => (fs.existsSync(process.env.FAKE_SEC_LOG) ? fs.readFileSync(process.env.FAKE_SEC_LOG, 'utf8') : '');
const loginJson = JSON.stringify({ claudeAiOauth: { accessToken: 'acc', refreshToken: TOKEN, expiresAt: 1 } });
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const write = (f, data) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data, null, 2), { mode: 0o600 });
};
const pluginsFile = (name, f = 'installed_plugins.json') => path.join(dirOf(name), 'plugins', f);
const extract = (dir, id, accounts) => write(path.join(dir, '.cchost-index', `${id}.json`), { v: 2, id, accounts });

// Profile "work" logged in through the Keychain, with plugins, a pin and
// search extracts that name it; profile "other" shares one of its sessions.
function setup() {
  const dir = dirOf('work');
  write(path.join(dir, '.claude.json'), { oauthAccount: { emailAddress: 'w@example.com' } });
  write(pluginsFile('work'), {
    version: 2,
    plugins: { 'x@m': [{ scope: 'user', installPath: path.join(dir, 'plugins', 'cache', 'm', 'x', '1.0.0'), version: '1.0.0' }] },
  });
  write(pluginsFile('work', 'known_marketplaces.json'), {
    m: { source: { source: 'github', repo: 'o/m' }, installLocation: path.join(dir, 'plugins', 'marketplaces', 'm') },
    near: { installLocation: `${dir}-two/plugins/marketplaces/near` },
  });
  write(path.join(dirOf('other'), '.claude.json'), {});
  extract(dir, 's1', { work: 5 });
  extract(dirOf('other'), 's2', { other: 3, work: 9 });
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  pins.pin('work', repo);
  putItems({ [svc('work')]: { account: 'me', secret: loginJson } });
  return { dir, repo };
}

function snapshot() {
  return {
    folders: fs.readdirSync(path.join(home, '.claude-profiles')).sort(),
    items: items(),
    plugins: fs.readFileSync(pluginsFile('work'), 'utf8'),
    markets: fs.readFileSync(pluginsFile('work', 'known_marketplaces.json'), 'utf8'),
    pins: profiles.readRegistry().pins,
    renamed: profiles.readRegistry().renamed,
    other: readJson(path.join(dirOf('other'), '.cchost-index', 's2.json')),
  };
}

describe('rewritePaths', () => {
  it('rewrites the folder and paths under it, not a sibling that shares the prefix', () => {
    const { value, count } = rename.rewritePaths(
      { a: '/h/.claude-profiles/work', b: ['/h/.claude-profiles/work/plugins/x'], c: '/h/.claude-profiles/work-two/x', d: 3, e: 'work' },
      '/h/.claude-profiles/work', '/h/.claude-profiles/client', { caseInsensitive: false },
    );
    expect(count).toBe(2);
    expect(value).toEqual({ a: '/h/.claude-profiles/client', b: ['/h/.claude-profiles/client/plugins/x'], c: '/h/.claude-profiles/work-two/x', d: 3, e: 'work' });
  });

  it('handles Windows paths in installed_plugins.json: backslashes, forward slashes, any case', () => {
    const from = 'C:\\Users\\Al\\.claude-profiles\\work';
    const to = 'C:\\Users\\Al\\.claude-profiles\\client';
    const raw = JSON.parse(String.raw`{"version":2,"plugins":{"x@m":[{"installPath":"C:\\Users\\Al\\.claude-profiles\\work\\plugins\\cache\\m\\x\\1.0.0"},{"installPath":"C:/Users/Al/.claude-profiles/work/plugins/cache/m/y"},{"installPath":"c:\\users\\al\\.CLAUDE-PROFILES\\WORK\\plugins\\z"},{"installPath":"C:\\Users\\Al\\.claude-profiles\\workshop\\p"}]}}`);
    const { value, count } = rename.rewritePaths(raw, from, to, { caseInsensitive: true });
    expect(count).toBe(3);
    expect(value.plugins['x@m'].map((p) => p.installPath)).toEqual([
      'C:\\Users\\Al\\.claude-profiles\\client\\plugins\\cache\\m\\x\\1.0.0',
      'C:/Users/Al/.claude-profiles/client/plugins/cache/m/y',
      'C:\\Users\\Al\\.claude-profiles\\client\\plugins\\z',
      'C:\\Users\\Al\\.claude-profiles\\workshop\\p',
    ]);
    expect(rename.rewritePaths(raw, from, to, { caseInsensitive: false }).count).toBe(2);
  });
});

describe.skipIf(isWin)('rename (Keychain)', () => {
  it('previews from attributes only and changes nothing', async () => {
    setup();
    const before = snapshot();
    const lines = await rename.preview('work', 'client', mac);
    expect(lines.some((l) => l.kind === 'error')).toBe(false);
    const text = lines.map((l) => l.text).join('\n');
    expect(text).toMatch(/Keychain login/);
    expect(text).toMatch(/1 path in plugins\/installed_plugins.json/);
    expect(text).toMatch(/1 path in plugins\/known_marketplaces.json/);
    expect(text).toMatch(/1 pinned folder/);
    expect(text).toMatch(/cchost rename client work/);
    expect(argvLog()).not.toMatch(/"-w"/);
    expect(snapshot()).toEqual(before);
  });

  it('copies the login, renames, rewrites plugins, pins and index, deletes the old item last', async () => {
    const { repo } = setup();
    const lines = await rename.apply('work', 'client', mac);
    expect(lines.some((l) => l.kind === 'error')).toBe(false);
    expect(fs.existsSync(dirOf('work'))).toBe(false);
    expect(readJson(path.join(dirOf('client'), '.claude.json')).oauthAccount.emailAddress).toBe('w@example.com');
    const kc = items();
    expect(kc[svc('work')]).toBeUndefined();
    expect(kc[svc('client')]).toEqual({ account: 'me', secret: loginJson });
    const ip = readJson(pluginsFile('client'));
    expect(ip.plugins['x@m'][0].installPath).toBe(path.join(dirOf('client'), 'plugins', 'cache', 'm', 'x', '1.0.0'));
    const km = readJson(pluginsFile('client', 'known_marketplaces.json'));
    expect(km.m.installLocation).toBe(path.join(dirOf('client'), 'plugins', 'marketplaces', 'm'));
    expect(km.near.installLocation).toBe(`${dirOf('work')}-two/plugins/marketplaces/near`);
    expect(profiles.readRegistry().pins).toEqual({ [repo]: 'client' });
    expect(readJson(path.join(dirOf('client'), '.cchost-index', 's1.json')).accounts).toEqual({ client: 5 });
    expect(readJson(path.join(dirOf('other'), '.cchost-index', 's2.json')).accounts).toEqual({ other: 3, client: 9 });
    expect(profiles.readRegistry().renamed).toMatchObject([{ from: 'work', to: 'client' }]);
    // The secret never went on argv.
    const log = argvLog();
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain(Buffer.from(TOKEN).toString('hex'));
    // The old item is deleted after the new one was written.
    const calls = log.trim().split('\n').map((l) => JSON.parse(l));
    const wrote = calls.findIndex((c) => c[0] === '-i');
    const deleted = calls.findIndex((c) => c[0] === 'delete-generic-password');
    expect(wrote).toBeGreaterThan(-1);
    expect(deleted).toBeGreaterThan(wrote);
    expect(lines.some((l) => /pointed 1 pinned folder at "client"/.test(l.text))).toBe(true);
    const backup = lines.find((l) => l.label === 'backup');
    expect(backup.text).toMatch(/backup \d{8}-/);
  });

  it('undo is renaming it back', async () => {
    setup();
    const before = snapshot();
    await rename.apply('work', 'client', mac);
    await rename.apply('client', 'work', mac);
    const after = snapshot();
    expect(after.renamed).toMatchObject([{ from: 'client', to: 'work' }]);
    expect({ ...after, renamed: undefined }).toEqual({ ...before, renamed: undefined });
  });

  it('rolls everything back when a step in the middle fails', async () => {
    setup();
    const before = snapshot();
    // The folder is renamed, then the plugin files can't be rewritten.
    const plugins = path.join(dirOf('work'), 'plugins');
    fs.chmodSync(plugins, 0o555);
    try {
      await expect(rename.apply('work', 'client', mac)).rejects.toThrow(/EACCES[\s\S]*Nothing was changed/);
    } finally {
      fs.chmodSync(fs.existsSync(plugins) ? plugins : path.join(dirOf('client'), 'plugins'), 0o755);
    }
    expect(fs.existsSync(dirOf('client'))).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(items()[svc('client')]).toBeUndefined();
  });

  it('rolls back the folder, files, pins and index when the old item cannot be deleted', async () => {
    setup();
    const before = snapshot();
    faults({ failDelete: [svc('work')] });
    await expect(rename.apply('work', 'client', mac)).rejects.toThrow(/Nothing was changed/);
    expect(snapshot()).toEqual(before);
    expect(readJson(path.join(dirOf('work'), '.cchost-index', 's1.json')).accounts).toEqual({ work: 5 });
  });

  it('a rollback leaves index records the rename did not change alone', async () => {
    setup();
    extract(dirOf('other'), 's9', { client: 2 });
    faults({ failDelete: [svc('work')] });
    await expect(rename.apply('work', 'client', mac)).rejects.toThrow(/Nothing was changed/);
    expect(readJson(path.join(dirOf('other'), '.cchost-index', 's9.json')).accounts).toEqual({ client: 2 });
    expect(readJson(path.join(dirOf('work'), '.cchost-index', 's1.json')).accounts).toEqual({ work: 5 });
  });

  it('puts the old item back when its delete went through but reported a failure', async () => {
    setup();
    const before = snapshot();
    faults({ deleteThenFail: [svc('work')] });
    await expect(rename.apply('work', 'client', mac)).rejects.toThrow(/Nothing was changed/);
    expect(snapshot()).toEqual(before);
  });

  it('a .credentials.json without a Keychain item just moves with the folder', async () => {
    setup();
    putItems({});
    write(path.join(dirOf('work'), '.credentials.json'), loginJson);
    await rename.apply('work', 'client', mac);
    expect(readJson(path.join(dirOf('client'), '.credentials.json'))).toEqual(JSON.parse(loginJson));
    expect(argvLog()).not.toMatch(/"-i"|delete-generic-password/);
  });

  it('refuses a profile with both a Keychain login and a .credentials.json', async () => {
    setup();
    write(path.join(dirOf('work'), '.credentials.json'), loginJson);
    await expect(rename.apply('work', 'client', mac)).rejects.toThrow(/credentials.json file as well as the Keychain/);
    expect(fs.existsSync(dirOf('work'))).toBe(true);
  });

  it('changes nothing when the new item cannot be written', async () => {
    setup();
    const before = snapshot();
    faults({ failWrite: [svc('client')] });
    await expect(rename.apply('work', 'client', mac)).rejects.toThrow(/refused the write/);
    expect(snapshot()).toEqual(before);
  });

  it('rolls back when Claude refreshed the login meanwhile', async () => {
    setup();
    faults({ refresh: { after: svc('client'), change: svc('work') } });
    await expect(rename.apply('work', 'client', mac)).rejects.toThrow(/changed while cchost was working/);
    expect(fs.existsSync(dirOf('work'))).toBe(true);
    expect(items()[svc('client')]).toBeUndefined();
    expect(items()[svc('work')].secret).toBe(`${loginJson}-refreshed`);
  });

  it('refuses: running sessions, existing names, leftover Keychain item, overflow, bad names', async () => {
    setup();
    const live = async () => [{ pid: 4242 }];
    await expect(rename.apply('work', 'client', { platform: 'darwin', live })).rejects.toThrow(/pid 4242/);
    await expect(rename.apply('work', 'other', mac)).rejects.toThrow(/already exists/);
    await expect(rename.apply('work', 'work', mac)).rejects.toThrow(/already has that name/);
    // Only where folder names ignore case; elsewhere WORK is another name.
    if (process.platform === 'darwin') await expect(rename.apply('work', 'WORK', mac)).rejects.toThrow(/upper and lower case|already exists/);
    await expect(rename.apply('work', '../x', mac)).rejects.toThrow(/disallowed/);
    await expect(rename.apply('nope', 'x', mac)).rejects.toThrow(/does not exist/);
    profiles.setAlias('me');
    await expect(rename.apply('work', 'me', mac)).rejects.toThrow(/existing account/);
    putItems({ ...items(), [svc('client')]: { account: 'me', secret: '{}' } });
    await expect(rename.apply('work', 'client', mac)).rejects.toThrow(/won't overwrite/);
    putItems({ [svc('work')]: { account: 'me', secret: loginJson }, [`${svc('work')}-overflow-1`]: { account: 'me', secret: 'x' } });
    await expect(rename.apply('work', 'client', mac)).rejects.toThrow(/several Keychain items/);
    expect(fs.existsSync(dirOf('work'))).toBe(true);
  });

  it('a profile without a Keychain login is renamed without touching the Keychain', async () => {
    setup();
    putItems({});
    await rename.apply('work', 'client', mac);
    expect(fs.existsSync(dirOf('client'))).toBe(true);
    expect(argvLog()).not.toMatch(/"-i"|delete-generic-password/);
  });
});

describe('rename (files)', () => {
  it('Linux/Windows: .credentials.json moves with the folder; security is never run', async () => {
    setup();
    write(path.join(dirOf('work'), '.credentials.json'), loginJson);
    fs.rmSync(process.env.FAKE_SEC_LOG, { force: true });
    await rename.apply('work', 'client', linux);
    expect(fs.readFileSync(path.join(dirOf('client'), '.credentials.json'), 'utf8')).toBe(loginJson);
    expect(argvLog()).toBe('');
    expect(items()[svc('work')]).toBeTruthy();
  });

  it('renaming the existing account only changes its name and pins', async () => {
    fs.mkdirSync(path.join(home, '.claude'));
    write(path.join(home, '.claude.json'), {});
    profiles.setAlias('me');
    const repo = path.join(home, 'repo');
    fs.mkdirSync(repo);
    pins.pin('me', repo);
    extract(path.join(home, '.claude'), 's3', { me: 1 });
    write(path.join(home, '.bashrc'), `alias c='cchost use me'\nexport P=${path.join(home, '.claude')}/x\n`);
    const lines = await rename.apply('me', 'mine', linux);
    expect(lines.find((l) => l.label === 'shell').text).toMatch(/~\/\.bashrc line 1 uses the old name;/);
    expect(lines[0].text).toMatch(/existing account/);
    expect(profiles.getAlias()).toBe('mine');
    // The key is the folder's real path (Windows may spell it differently).
    expect(Object.values(profiles.readRegistry().pins)).toEqual(['mine']);
    expect(profiles.readRegistry().renamed).toBeUndefined();
    expect(readJson(path.join(home, '.claude', '.cchost-index', 's3.json')).accounts).toEqual({ mine: 1 });
  });

  it('points out shell lines, pin files and an exported CLAUDE_CONFIG_DIR that use the old name', async () => {
    const { repo } = setup();
    fs.writeFileSync(path.join(repo, '.cchost'), 'work\n');
    write(path.join(home, '.zshrc'), [
      '# start',
      `export CLAUDE_CONFIG_DIR=~/.claude-profiles/work`,
      "alias cw='cchost use work'",
      'alias cx="cc work-two"',
      `export X="${dirOf('work')}/bin"`,
    ].join('\n'));
    write(path.join(home, '.config', 'fish', 'config.fish'), 'alias cw "cc work --resume"\n');
    process.env.CLAUDE_CONFIG_DIR = dirOf('work');
    const lines = await rename.preview('work', 'client', linux);
    const text = lines.map((l) => l.text).join('\n');
    expect(text).toMatch(/~\/\.zshrc line 2, 3, 5 use the old name or path/);
    expect(text).toMatch(/config\.fish line 1 uses/);
    expect(text).toMatch(/repo[\\/]\.cchost still says "work"/);
    expect(text).toMatch(/CLAUDE_CONFIG_DIR set to the old path/);
    expect(text).not.toMatch(/alias cw/);
    expect(fs.readFileSync(path.join(home, '.zshrc'), 'utf8')).toMatch(/profiles\/work$/m);
  });

  it('doctor warns when the old folder comes back, until it is gone or reused by add', async () => {
    setup();
    await rename.apply('work', 'client', linux);
    expect(doctor.checkRenamed()).toEqual([]);
    fs.mkdirSync(dirOf('work'));
    const [w] = doctor.checkRenamed();
    expect(w.status).toBe('warn');
    expect(w.message).toMatch(/exists again/);
    fs.rmSync(dirOf('work'), { recursive: true });
    actions.ACTIONS.add({ name: 'work' }, { dryRun: false });
    expect(doctor.checkRenamed()).toEqual([]);
    expect(profiles.readRegistry().renamed).toBeUndefined();
  });
});

describe('CLI', () => {
  async function capture(...argv) {
    const w = process.stdout.write;
    let out = '';
    process.stdout.write = (t) => { out += t; return true; };
    let code;
    try {
      code = await cli.run(argv);
    } finally {
      process.stdout.write = w;
    }
    return { code, out };
  }

  it('--dry-run --json prints one JSON document; a refusal exits 1', async () => {
    setup();
    putItems({});
    const dry = await capture('rename', 'work', 'client', '--dry-run', '--json');
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.out)).toMatchObject({ ok: true, dryRun: true });
    expect(fs.existsSync(dirOf('work'))).toBe(true);
    const bad = await capture('rename', 'work', 'other', '--json');
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.out).error).toMatch(/already exists/);
    await expect(cli.run(['rename', 'work'])).rejects.toThrow(/Usage: cchost rename/);
  });

  it('cc rename goes to cchost, not the C compiler', () => {
    expect(ccforward.shouldForward(['rename', 'a', 'b'])).toBe(false);
  });
});
