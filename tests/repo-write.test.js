import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoWrite = require('../lib/repo-write.js');
const actions = require('../lib/actions.js');
const jsonfile = require('../lib/jsonfile.js');
const backup = require('../lib/backup.js');
const uiServer = require('../lib/ui/server.js');

const isWin = process.platform === 'win32';
const SECRET = 'sk-SENTINEL-repowrite-0123456789abcdef';
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

let home;
let outside;
let realHomedir;
const savedEnv = {};
let L;

const write = (f, d) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof d === 'string' ? d : JSON.stringify(d));
};
const skill = (dir, name) => write(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: about ${name}\n---\n`);
const id = (p) => crypto.createHash('sha256').update(p).digest('hex').slice(0, 16);
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString();
const local = (dir = L.repo) => path.join(dir, '.claude', 'settings.local.json');
const readLocal = (dir) => JSON.parse(fs.readFileSync(local(dir), 'utf8'));
const noLive = async () => [];
const set = (params, { dryRun = false, live = noLive } = {}) => actions.ACTIONS['repo-set'](params, { dryRun, live });
const texts = (lines) => lines.map((l) => l.text).join('\n');
const undoId = (lines) => /cchost restore (\S+)/.exec(texts(lines))[1];
const addProject = (p) => {
  const f = path.join(home, '.claude.json');
  const data = JSON.parse(fs.readFileSync(f, 'utf8'));
  data.projects[p] = {};
  write(f, data);
};

function fixture() {
  const code = path.join(home, 'code');
  L = {
    repo: path.join(code, 'repo'),
    wt: path.join(code, 'wt'),
    plain: path.join(code, 'plain'),
    gone: path.join(code, 'gone'),
    temp: path.join(outside, 'scratch'),
    pool: path.join(home, '.claude'),
    marker: path.join(outside, 'fsmonitor-ran'),
  };
  fs.mkdirSync(L.repo, { recursive: true });
  git(L.repo, 'init', '-q');
  git(L.repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(L.repo, 'worktree', 'add', '-q', L.wt);
  write(path.join(outside, 'hook.sh'), `#!/bin/sh\ntouch "${L.marker}"\n`);
  fs.chmodSync(path.join(outside, 'hook.sh'), 0o755);
  git(L.repo, 'config', 'core.fsmonitor', path.join(outside, 'hook.sh'));
  write(path.join(L.repo, '.claude', 'settings.json'), { env: { TEAM: SECRET } });
  skill(path.join(L.repo, '.claude', 'skills', 'proj'), 'Project Skill');
  fs.mkdirSync(L.plain, { recursive: true });
  fs.mkdirSync(L.temp, { recursive: true });

  skill(path.join(L.pool, 'skills', 'alpha'), 'alpha');
  write(path.join(L.pool, 'settings.json'), { skillOverrides: { alpha: 'off' }, env: { API_KEY: SECRET } });
  const install = path.join(L.pool, 'plugins', 'cache', 'rmkt', 'rplug', '1.0.0');
  write(path.join(install, '.claude-plugin', 'plugin.json'), { name: 'rplug' });
  skill(path.join(install, 'skills', 'pskill'), 'pskill');
  write(path.join(L.pool, 'plugins', 'installed_plugins.json'), { version: 2, plugins: { 'rplug@rmkt': [{ scope: 'user', installPath: install }] } });
  write(path.join(home, '.claude.json'), {
    mcpServers: { db: { command: 'db', env: { K: SECRET } } },
    projects: { [L.repo]: {}, [L.wt]: {}, [L.plain]: {}, [L.gone]: {}, [L.temp]: {}, [home]: {} },
  });
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-rw-')));
  outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-rw-out-')));
  realHomedir = os.homedir;
  os.homedir = () => home;
  for (const [k, v] of Object.entries({ ...GIT_ENV, HOME: home, XDG_CONFIG_HOME: path.join(outside, 'xdg') })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  fixture();
});

afterEach(() => {
  os.homedir = realHomedir;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe.skipIf(isWin)('repo-set preview', () => {
  it('shows each change, writes nothing and records the target hash', async () => {
    const { result: lines, expect: seen } = await jsonfile.recordReads(() => set({
      repoId: id(L.repo),
      changes: [{ kind: 'skill', key: 'alpha', value: 'on' }, { kind: 'plugin', key: 'rplug@rmkt', value: false }],
    }, { dryRun: true }));
    expect(lines.filter((l) => l.kind === 'change').map((l) => l.label)).toEqual(['skill', 'plugin']);
    expect(texts(lines)).toMatch(/alpha: not set → on/);
    expect(texts(lines)).toMatch(/rplug@rmkt: not set → off/);
    expect(texts(lines)).toMatch(/takes effect in new Claude sessions/);
    expect(fs.existsSync(local())).toBe(false);
    expect(Object.keys(seen)).toEqual([local()]);
  });

  it('says a value is already set', async () => {
    write(local(), { skillOverrides: { alpha: 'off' } });
    const lines = await set({ repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'off' }] }, { dryRun: true });
    expect(lines.filter((l) => l.kind === 'change')).toEqual([]);
    expect(texts(lines)).toMatch(/alpha: already off here/);
  });

  it('counts worktrees and live sessions in the folder', async () => {
    const live = async () => [{ pid: 9, profile: 'default', cwd: L.wt }, { pid: 10, profile: 'default', cwd: path.join(L.repo, 'src') }];
    const lines = await set({ repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }] }, { dryRun: true, live });
    expect(texts(lines)).toMatch(/applies to 1 worktree\b/);
    expect(lines.find((l) => /2 sessions running here; restart them/.test(l.text)).kind).toBe('warn');
  });
});

describe.skipIf(isWin)('repo-set apply', () => {
  it('creates settings.local.json with only the changed keys; restore deletes it again', async () => {
    const lines = await set({
      repoId: id(L.repo),
      changes: [{ kind: 'skill', key: 'proj', value: 'name-only' }, { kind: 'plugin', key: 'rplug@rmkt', value: false }],
      excludeLocal: true,
    });
    expect(readLocal()).toEqual({ skillOverrides: { proj: 'name-only' }, enabledPlugins: { 'rplug@rmkt': false } });
    expect(texts(lines)).toMatch(/takes effect in new Claude sessions/);
    const bid = undoId(lines);
    expect(backup.list().find((b) => b.id === bid).entries).toEqual([{ kind: 'repo-local', path: local(), label: null }]);
    await actions.ACTIONS.restore({ id: bid }, { dryRun: false });
    expect(fs.existsSync(local())).toBe(false);
  });

  it('keeps every other key and the formatting; inherit removes the key and empty objects', async () => {
    const before = `{\n    "permissions": {\n        "allow": ["Bash(ls)"]\n    },\n    "skillOverrides": {\n        "alpha": "off"\n    },\n    "enabledPlugins": {\n        "rplug@rmkt": true\n    }\n}\n`;
    write(local(), before);
    await set({ repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'inherit' }, { kind: 'plugin', key: 'rplug@rmkt', value: false }] });
    const raw = fs.readFileSync(local(), 'utf8');
    expect(JSON.parse(raw)).toEqual({ permissions: { allow: ['Bash(ls)'] }, enabledPlugins: { 'rplug@rmkt': false } });
    expect(raw).toMatch(/^\{\n {4}"permissions"/);
    expect(raw.endsWith('}\n')).toBe(true);
  });

  it('a list value in enabledPlugins: preview names it, inherit removes it, on replaces it', async () => {
    write(local(), { enabledPlugins: { 'rplug@rmkt': ['a', 'b'] } });
    const lines = await set({ repoId: id(L.repo), changes: [{ kind: 'plugin', key: 'rplug@rmkt', value: 'inherit' }] }, { dryRun: true });
    expect(texts(lines)).toMatch(/rplug@rmkt: list: a,b → not set/);
    await set({ repoId: id(L.repo), changes: [{ kind: 'plugin', key: 'rplug@rmkt', value: 'inherit' }] });
    expect(readLocal()).toEqual({});
    write(local(), { enabledPlugins: { 'rplug@rmkt': ['a'] } });
    await set({ repoId: id(L.repo), changes: [{ kind: 'plugin', key: 'rplug@rmkt', value: true }] });
    expect(readLocal()).toEqual({ enabledPlugins: { 'rplug@rmkt': true } });
    await expect(set({ repoId: id(L.repo), changes: [{ kind: 'plugin', key: 'rplug@rmkt', value: ['x'] }] })).rejects.toThrow(/true, false or "inherit"/);
  });

  it('one backup per apply; restore puts the old file back', async () => {
    write(local(), { skillOverrides: { alpha: 'off' }, env: { LOCAL: SECRET } });
    const n = backup.list().length;
    const lines = await set({ repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }, { kind: 'skill', key: 'proj', value: 'off' }] });
    expect(backup.list().length).toBe(n + 1);
    expect(readLocal().skillOverrides).toEqual({ alpha: 'on', proj: 'off' });
    await actions.ACTIONS.restore({ id: undoId(lines) }, { dryRun: false });
    expect(readLocal()).toEqual({ skillOverrides: { alpha: 'off' }, env: { LOCAL: SECRET } });
  });

  it('writes nothing and makes no backup when nothing changes', async () => {
    write(local(), { skillOverrides: { alpha: 'off' } });
    const n = backup.list().length;
    const lines = await set({ repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'off' }] });
    expect(backup.list().length).toBe(n);
    expect(texts(lines)).not.toMatch(/cchost restore/);
  });

  it('a worktree writes to its main checkout and never creates .claude in the worktree', async () => {
    const lines = await set({ repoId: id(L.wt), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }], excludeLocal: true });
    expect(readLocal(L.repo)).toEqual({ skillOverrides: { alpha: 'on' } });
    expect(fs.existsSync(path.join(L.wt, '.claude'))).toBe(false);
    expect(texts(lines)).toMatch(/applies to 1 worktree\b/);
  });

  it('a plain folder gets its .claude folder created', async () => {
    await set({ repoId: id(L.plain), changes: [{ kind: 'skill', key: 'alpha', value: 'user-invocable-only' }] });
    expect(readLocal(L.plain)).toEqual({ skillOverrides: { alpha: 'user-invocable-only' } });
  });

  it('never runs the repo\'s fsmonitor program', async () => {
    await set({ repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }] }, { dryRun: true });
    await set({ repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }], excludeLocal: true });
    expect(fs.existsSync(L.marker)).toBe(false);
  });
});

describe.skipIf(isWin)('repo-set and git', () => {
  it('a tracked file needs allowTracked', async () => {
    write(local(), { skillOverrides: {} });
    git(L.repo, 'add', '-f', '.claude/settings.local.json');
    const change = { repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }] };
    const preview = await set(change, { dryRun: true });
    expect(preview.find((l) => l.code === 'tracked')).toMatchObject({ kind: 'warn' });
    await expect(set(change)).rejects.toThrow(/git tracks .*allowTracked/);
    expect(readLocal()).toEqual({ skillOverrides: {} });
    await set({ ...change, allowTracked: true });
    expect(readLocal()).toEqual({ skillOverrides: { alpha: 'on' } });
  });

  it('a new file git would not ignore: warns, and excludeLocal adds it to .git/info/exclude only', async () => {
    const change = { repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }] };
    const preview = await set(change, { dryRun: true });
    expect(preview.find((l) => l.code === 'not-ignored')).toMatchObject({ kind: 'warn' });
    await set({ ...change, excludeLocal: true });
    expect(fs.readFileSync(path.join(L.repo, '.git', 'info', 'exclude'), 'utf8')).toMatch(/^\/\.claude\/settings\.local\.json$/m);
    expect(fs.existsSync(path.join(L.repo, '.gitignore'))).toBe(false);
    expect(git(L.repo, 'check-ignore', '.claude/settings.local.json').trim()).toBe('.claude/settings.local.json');
  });

  it('no warning when git already ignores the file', async () => {
    write(path.join(L.repo, '.git', 'info', 'exclude'), '.claude/settings.local.json\n');
    const preview = await set({ repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }] }, { dryRun: true });
    expect(preview.some((l) => l.code === 'not-ignored' || l.code === 'tracked')).toBe(false);
  });

  it('without excludeLocal an unignored new file is still written (warned in the preview)', async () => {
    await set({ repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }] });
    expect(readLocal()).toEqual({ skillOverrides: { alpha: 'on' } });
    expect(fs.existsSync(path.join(L.repo, '.git', 'info', 'exclude')) && fs.readFileSync(path.join(L.repo, '.git', 'info', 'exclude'), 'utf8')).not.toMatch(/settings\.local/);
  });
});

describe.skipIf(isWin)('repo-set refuses', () => {
  const one = (repoId, c = { kind: 'skill', key: 'alpha', value: 'off' }) => set({ repoId, changes: [c] }, { dryRun: true });

  it('home, missing, temp, unknown ids and paths', async () => {
    await expect(one(id(home))).rejects.toThrow(/read-only/);
    await expect(one(id(L.gone))).rejects.toThrow(/read-only|no longer exists/);
    await expect(one(id(L.temp))).rejects.toThrow(/temporary/);
    await expect(one('0123456789abcdef')).rejects.toMatchObject({ status: 404 });
    await expect(one(L.repo)).rejects.toMatchObject({ status: 400 });
    await expect(set({ repoId: id(L.repo), changes: [] }, { dryRun: true })).rejects.toMatchObject({ status: 400 });
  });

  it('bad values, plugin skills and unknown keys', async () => {
    const r = id(L.repo);
    await expect(one(r, { kind: 'skill', key: 'alpha', value: 'disabled' })).rejects.toThrow(/on, name-only, user-invocable-only, off/);
    await expect(one(r, { kind: 'plugin', key: 'rplug@rmkt', value: 'off' })).rejects.toThrow(/true, false/);
    await expect(one(r, { kind: 'skill', key: 'rplug:pskill', value: 'off' })).rejects.toThrow(/plugin/);
    await expect(one(r, { kind: 'skill', key: 'nope:thing', value: 'off' })).rejects.toThrow(/plugin/);
    await expect(one(r, { kind: 'skill', key: 'Alpha', value: 'off' })).rejects.toMatchObject({ status: 404 });
    await expect(one(r, { kind: 'plugin', key: 'nope@x', value: true })).rejects.toMatchObject({ status: 404 });
    await expect(one(r, { kind: 'mcp', key: 'db', value: true })).rejects.toMatchObject({ status: 400 });
    await expect(one(r, { kind: 'skill', key: '__proto__', value: 'off' })).rejects.toMatchObject({ status: 400 });
  });

  it('an existing file Claude ignores, with Claude\'s reason', async () => {
    write(local(), '{ nope');
    await expect(one(id(L.repo))).rejects.toThrow(/not valid JSON/);
    write(local(), { skillOverrides: { alpha: 'bogus' } });
    await expect(one(id(L.repo))).rejects.toThrow(/Claude ignores this whole file: skillOverrides "alpha" is "bogus"/);
    write(local(), `{"x":"${'a'.repeat(1024 * 1024)}"}`);
    await expect(one(id(L.repo))).rejects.toThrow(/over 1 MiB/);
  });

  it('a linked .claude folder or settings file', async () => {
    write(path.join(outside, 'elsewhere', 'settings.local.json'), '{}');
    fs.symlinkSync(path.join(outside, 'elsewhere', 'settings.local.json'), local());
    await expect(one(id(L.repo))).rejects.toThrow(/link/);
    fs.rmSync(path.join(L.repo, '.claude'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'elsewhere'), path.join(L.repo, '.claude'));
    await expect(set({ repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'off' }] })).rejects.toThrow(/link/);
    expect(fs.readFileSync(path.join(outside, 'elsewhere', 'settings.local.json'), 'utf8')).toBe('{}');
  });

  it('restore refuses a .claude folder that became a link', async () => {
    write(local(), { skillOverrides: { alpha: 'off' } });
    const lines = await set({ repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }] });
    fs.renameSync(path.join(L.repo, '.claude'), path.join(outside, 'moved'));
    fs.symlinkSync(path.join(outside, 'moved'), path.join(L.repo, '.claude'));
    await expect(actions.ACTIONS.restore({ id: undoId(lines) }, { dryRun: false })).rejects.toThrow(/link/);
    expect(JSON.parse(fs.readFileSync(path.join(outside, 'moved', 'settings.local.json'), 'utf8'))).toEqual({ skillOverrides: { alpha: 'on' } });
  });
});

describe.skipIf(isWin)('repo-set: main checkouts, subfolders and git edge cases', () => {
  const alphaOff = (repoId, extra = {}) => set({ repoId, changes: [{ kind: 'skill', key: 'alpha', value: 'off' }], ...extra });

  it('a worktree whose main checkout is home is read-only; restore will not write home either', async () => {
    git(home, 'init', '-q');
    git(home, 'commit', '-q', '--allow-empty', '-m', 'init');
    const dot = path.join(home, 'dotwt');
    git(home, 'worktree', 'add', '-q', dot);
    addProject(dot);
    await expect(alphaOff(id(dot), { excludeLocal: true })).rejects.toThrow(/read-only/);
    expect(fs.existsSync(path.join(home, '.claude', 'settings.local.json'))).toBe(false);
    expect(() => backup.begin('x').touch(path.join(home, '.claude', 'settings.local.json'), { kind: 'repo-local' })).toThrow(/home/);
  });

  it('a subfolder of a repo writes the git root\'s file, and a tracked one needs allowTracked', async () => {
    const pkg = path.join(L.repo, 'pkg');
    fs.mkdirSync(pkg);
    addProject(pkg);
    write(local(), { skillOverrides: {} });
    git(L.repo, 'add', '-f', '.claude/settings.local.json');
    const preview = await set({ repoId: id(pkg), changes: [{ kind: 'skill', key: 'alpha', value: 'off' }] }, { dryRun: true });
    expect(preview.find((l) => l.code === 'tracked')).toMatchObject({ kind: 'warn' });
    await expect(alphaOff(id(pkg))).rejects.toThrow(/allowTracked/);
    await alphaOff(id(pkg), { allowTracked: true });
    expect(readLocal()).toEqual({ skillOverrides: { alpha: 'off' } });
    expect(fs.existsSync(path.join(pkg, '.claude'))).toBe(false);
  });

  it('a .git file (separate git dir): no exclude offer, and apply still finishes with an undo id', async () => {
    const sep = path.join(home, 'code', 'sep');
    execFileSync('git', ['init', '-q', `--separate-git-dir=${path.join(outside, 'sep.git')}`, sep], { stdio: 'pipe' });
    addProject(sep);
    const preview = await set({ repoId: id(sep), changes: [{ kind: 'skill', key: 'alpha', value: 'off' }] }, { dryRun: true });
    expect(preview.some((l) => l.code === 'not-ignored')).toBe(false);
    expect(texts(preview)).not.toMatch(/info\/exclude/);
    const lines = await alphaOff(id(sep), { excludeLocal: true });
    expect(readLocal(sep)).toEqual({ skillOverrides: { alpha: 'off' } });
    expect(undoId(lines)).toBeTruthy();
  });

  it('a worktree with its own .claude: preview says both files apply and the main checkout\'s wins', async () => {
    write(local(L.wt), { skillOverrides: { proj: 'off' } });
    const lines = await set({ repoId: id(L.wt), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }] }, { dryRun: true });
    expect(texts(lines)).not.toMatch(/may not read/);
    expect(texts(lines)).toMatch(/own settings\.local\.json also applies; the main checkout's wins/);
  });

  it('a conflict after cchost wrote keeps the backup and says how to undo', async () => {
    write(local(), { skillOverrides: { alpha: 'on' } });
    const real = jsonfile.patchJson;
    const spy = vi.spyOn(jsonfile, 'patchJson').mockImplementation((...args) => {
      real(...args);
      throw Object.assign(new Error('changed right after'), { code: 'ECONFLICT', status: 409, written: true });
    });
    try {
      await expect(alphaOff(id(L.repo))).rejects.toThrow(/cchost restore \S+/);
    } finally {
      spy.mockRestore();
    }
    const last = backup.list()[0];
    expect(last.entries[0].path).toBe(local());
    await actions.ACTIONS.restore({ id: last.id }, { dryRun: false });
    expect(readLocal()).toEqual({ skillOverrides: { alpha: 'on' } });
  });
});

describe.skipIf(isWin)('repo-set: MCP servers', () => {
  const install = () => path.join(L.pool, 'plugins', 'cache', 'rmkt', 'rplug', '1.0.0');
  const mcp = (key, value) => ({ kind: 'mcp', key, value });
  const one = (c, opts) => set({ repoId: id(L.repo), changes: [c], excludeLocal: true }, opts);

  beforeEach(() => {
    write(path.join(L.repo, '.mcp.json'), {
      mcpServers: {
        projsrv: { type: 'http', url: `https://u:${SECRET}@h.example/mcp?token=${SECRET}`, headers: { Authorization: `Bearer ${SECRET}` } },
        argsrv: { command: 'node', args: ['s.js', '--api-key', SECRET], env: { K: SECRET } },
      },
    });
    write(path.join(install(), '.mcp.json'), { mcpServers: { plugsrv: { command: 'p', env: { T: SECRET } } } });
    write(path.join(L.pool, 'settings.json'), { skillOverrides: { alpha: 'off' }, deniedMcpServers: [{ serverName: 'argsrv' }], env: { API_KEY: SECRET } });
  });

  it('off adds a serverName entry and keeps every other entry; inherit removes all of its own', async () => {
    write(local(), { deniedMcpServers: [{ serverUrl: 'https://x.example/*' }, { serverName: 'db' }, { serverCommand: ['a', 'b'] }, { serverName: 'db' }], other: 1 });
    const prev = await one(mcp('projsrv', 'off'), { dryRun: true });
    expect(texts(prev)).toMatch(/projsrv: not set → off/);
    expect(prev.find((l) => l.kind === 'change').label).toBe('mcp');
    await one(mcp('projsrv', 'off'));
    expect(readLocal()).toEqual({ deniedMcpServers: [{ serverUrl: 'https://x.example/*' }, { serverName: 'db' }, { serverCommand: ['a', 'b'] }, { serverName: 'db' }, { serverName: 'projsrv' }], other: 1 });
    expect(texts(await one(mcp('projsrv', 'off'), { dryRun: true }))).toMatch(/projsrv: already off here/);
    await one(mcp('db', 'inherit'));
    expect(readLocal().deniedMcpServers).toEqual([{ serverUrl: 'https://x.example/*' }, { serverCommand: ['a', 'b'] }, { serverName: 'projsrv' }]);
  });

  it('an entry Claude skips (two keys) is left alone and does not count as off', async () => {
    write(local(), { deniedMcpServers: [{ serverName: 'projsrv', serverUrl: 'x' }] });
    expect(texts(await one(mcp('projsrv', 'off'), { dryRun: true }))).toMatch(/projsrv: not set → off/);
    await one(mcp('projsrv', 'off'));
    await one(mcp('projsrv', 'inherit'));
    expect(readLocal()).toEqual({ deniedMcpServers: [{ serverName: 'projsrv', serverUrl: 'x' }] });
  });

  it('removing the last entry removes the key; a new file holds only the list', async () => {
    await one(mcp('plugin:rplug:plugsrv', 'off'));
    expect(readLocal()).toEqual({ deniedMcpServers: [{ serverName: 'plugin:rplug:plugsrv' }] });
    await one(mcp('plugin:rplug:plugsrv', 'inherit'));
    expect(readLocal()).toEqual({});
  });

  it('refuses unknown servers, bad values, locked servers and a deniedMcpServers that is not a list', async () => {
    await expect(one(mcp('plugsrv', 'off'), { dryRun: true })).rejects.toMatchObject({ status: 404 });
    await expect(one(mcp('nope', 'off'), { dryRun: true })).rejects.toMatchObject({ status: 404 });
    await expect(one(mcp('projsrv', 'on'), { dryRun: true })).rejects.toMatchObject({ status: 400 });
    await expect(one(mcp('projsrv', false), { dryRun: true })).rejects.toMatchObject({ status: 400 });
    await expect(one(mcp('argsrv', 'off'), { dryRun: true })).rejects.toThrow(/user settings.*can't undo/);
    write(local(), { deniedMcpServers: { projsrv: true } });
    await expect(one(mcp('projsrv', 'off'), { dryRun: true })).rejects.toThrow(/deniedMcpServers/);
    expect(readLocal()).toEqual({ deniedMcpServers: { projsrv: true } });
  });

  it('a worktree writes the deny to its main checkout', async () => {
    await set({ repoId: id(L.wt), changes: [mcp('db', 'off')], excludeLocal: true });
    expect(readLocal()).toEqual({ deniedMcpServers: [{ serverName: 'db' }] });
    expect(fs.existsSync(path.join(L.wt, '.claude'))).toBe(false);
  });

  it('no env, header, arg or URL secret in preview, apply or /api/repo-shaped output', async () => {
    const lines = [
      ...await one(mcp('projsrv', 'off'), { dryRun: true }),
      ...await one(mcp('projsrv', 'off')),
      ...await one(mcp('argsrv', 'inherit'), { dryRun: true }).catch((e) => [{ text: e.message }]),
    ];
    expect(JSON.stringify(lines)).not.toContain('SENTINEL');
    expect(fs.readFileSync(local(), 'utf8')).not.toContain('SENTINEL');
  });
});

function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* text */ }
        const sc = res.headers['set-cookie'];
        resolve({ status: res.statusCode, text: data, json, cookie: sc ? sc[0].split(';')[0] : null });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

describe.skipIf(isWin)('repo routes', () => {
  let server;
  let port;
  let cookie;
  const host = () => ({ Host: `127.0.0.1:${port}` });
  const auth = () => ({ ...host(), 'X-CCHost': '1', Cookie: cookie });
  const get = (p, headers = auth()) => request(port, { path: p, headers });
  const post = (p, body) => request(port, { method: 'POST', path: p, body, headers: { ...auth(), 'Content-Type': 'application/json' } });

  beforeEach(async () => {
    server = uiServer.createServer({ user: 'u', pass: 'p' });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    const login = await request(port, { method: 'POST', path: '/api/login', body: { user: 'u', pass: 'p' }, headers: { ...host(), 'X-CCHost': '1', 'Content-Type': 'application/json' } });
    cookie = login.cookie;
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
  });

  it('GET /api/repos lists folders; GET /api/repo shows one by id with sessions', async () => {
    const list = await get('/api/repos');
    expect(list.status).toBe(200);
    expect(list.json.repos.find((r) => r.path === L.repo)).toMatchObject({ id: id(L.repo), kind: 'repo', worktrees: [{ id: id(L.wt), path: L.wt }], sessions: [] });
    const one = await get(`/api/repo?id=${id(L.repo)}&profile=default`);
    expect(one.status).toBe(200);
    expect(Object.keys(one.json).sort()).toEqual(['accounts', 'files', 'git', 'mcp', 'plugins', 'profile', 'repo', 'sessions', 'skills']);
    expect(one.json.mcp.find((s) => s.key === 'db')).toMatchObject({ scope: 'user', status: 'on', locked: false });
    expect(one.json.accounts).toContain('default');
    expect(one.json.skills.find((s) => s.key === 'alpha')).toMatchObject({ values: { user: 'off' }, effective: 'off', locked: false });
    expect(one.json.plugins.find((p) => p.id === 'rplug@rmkt')).toMatchObject({ installed: true });
  });

  it('GET /api/repo says whether git tracks the local file, without running fsmonitor', async () => {
    expect((await get(`/api/repo?id=${id(L.repo)}`)).json.git).toEqual({ tracked: false, ignored: false, canExclude: true });
    expect((await get(`/api/repo?id=${id(L.plain)}`)).json.git).toBe(null);
    write(local(), { skillOverrides: { alpha: 'on' } });
    git(L.repo, 'add', '-f', '.claude/settings.local.json');
    fs.rmSync(L.marker, { force: true });
    expect((await get(`/api/repo?id=${id(L.wt)}`)).json.git).toEqual({ tracked: true, ignored: null, canExclude: true });
    await get('/api/repos');
    expect(fs.existsSync(L.marker)).toBe(false);
  });

  it('GET /api/repo takes ids only', async () => {
    expect((await get(`/api/repo?id=${encodeURIComponent(L.repo)}`)).status).toBe(400);
    expect((await get('/api/repo?id=0123456789abcdef')).status).toBe(404);
    expect((await get(`/api/repo?id=${id(L.repo)}&profile=ghost`)).status).toBe(404);
  });

  it('needs a session, the X-CCHost header and a local Host', async () => {
    expect((await get('/api/repos', { ...host(), 'X-CCHost': '1' })).status).toBe(401);
    expect((await get('/api/repo?id=0', { ...host(), Cookie: cookie })).status).toBe(403);
    expect((await get('/api/repos', { ...auth(), Host: 'evil.example' })).status).toBe(403);
  });

  it('preview then apply with expect; a stale preview is a 409 that changes nothing', async () => {
    const body = { action: 'repo-set', repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }], excludeLocal: true };
    const prev = await post('/api/preview', body);
    expect(prev.status).toBe(200);
    expect(Object.keys(prev.json.expect)).toEqual([local()]);
    write(local(), { skillOverrides: { proj: 'off' } });
    const stale = await post('/api/apply', { ...body, expect: prev.json.expect });
    expect(stale.status).toBe(409);
    expect(stale.json.stale).toBe(true);
    expect(readLocal()).toEqual({ skillOverrides: { proj: 'off' } });
    const again = await post('/api/preview', body);
    const ok = await post('/api/apply', { ...body, expect: again.json.expect });
    expect(ok.status).toBe(200);
    expect(ok.json.entry.title).toMatch(/folder/);
    expect(readLocal()).toEqual({ skillOverrides: { proj: 'off', alpha: 'on' } });
  });

  it('a refused apply is an error with the reason, not a 200', async () => {
    const res = await post('/api/apply', { action: 'repo-set', repoId: id(home), changes: [{ kind: 'skill', key: 'alpha', value: 'off' }] });
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/read-only/);
  });

  it('no secret reaches any repo route', async () => {
    write(local(), { skillOverrides: { alpha: 'off' }, env: { LOCAL: SECRET } });
    write(path.join(L.repo, '.mcp.json'), { mcpServers: { projsrv: { url: `https://u:${SECRET}@h.example/?key=${SECRET}`, headers: { A: SECRET }, args: ['--token', SECRET] } } });
    const body = { action: 'repo-set', repoId: id(L.repo), changes: [{ kind: 'skill', key: 'alpha', value: 'on' }, { kind: 'mcp', key: 'projsrv', value: 'off' }], excludeLocal: true };
    const prev = await post('/api/preview', body);
    const out = [
      await get('/api/repos'),
      await get(`/api/repo?id=${id(L.repo)}`),
      await get(`/api/repo?id=${id(L.wt)}`),
      prev,
      await post('/api/apply', { ...body, expect: prev.json.expect }),
      await get('/api/backups'),
    ];
    for (const res of out) {
      expect(res.status).toBe(200);
      expect(res.text).not.toContain('SENTINEL');
    }
  });
});

describe('repo-write module', () => {
  it('is registered as the repo-set action', () => {
    expect(typeof actions.ACTIONS['repo-set']).toBe('function');
    expect(typeof repoWrite.planRepoChange).toBe('function');
  });
});
