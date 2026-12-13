import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import repos from '../lib/repos.js';
import paths from '../lib/paths.js';
import cli from '../lib/cli/index.js';

const SECRET = 'sk-SENTINEL-repos-0123456789abcdef';
const T_REPO = Date.UTC(2026, 11, 10, 9, 0, 0);
const T_WT = Date.UTC(2026, 11, 12, 9, 0, 0);

let home;
let tmpOutside;
let realHomedir;
let L;

const write = (f, d) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof d === 'string' ? d : JSON.stringify(d));
};
const skill = (dir, name, description = `about ${name}`) => write(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: "${description}"\n---\nbody\n`);
const id = (p) => crypto.createHash('sha256').update(p).digest('hex').slice(0, 16);
const noLive = async () => [];
const byPath = (list, p) => list.find((r) => r.path === p);

// A realistic machine: the default account plus profile "work", a git repo
// with a worktree, a plain folder, a missing one, home itself, a folder known
// only from a session file, and a repo whose settings.local.json is invalid.
function fixture() {
  const code = path.join(home, 'code');
  L = {
    repo: path.join(code, 'repo'),
    wt: path.join(code, 'wt'),
    plain: path.join(code, 'plain'),
    gone: path.join(code, 'gone'),
    fromSession: path.join(code, 'from-session'),
    bad: path.join(code, 'bad'),
    link: path.join(home, 'repo-link'),
    temp: path.join(tmpOutside, 'scratch'),
    pool: path.join(home, '.claude'),
    work: path.join(home, '.claude-profiles', 'work'),
  };
  // Repo with committed and local settings and a project skill.
  fs.mkdirSync(path.join(L.repo, '.git', 'worktrees', 'wt'), { recursive: true });
  write(path.join(L.repo, '.claude', 'settings.json'), { skillOverrides: { 'proj-skill': 'off', alpha: 'name-only' }, env: { TOKEN: SECRET } });
  write(path.join(L.repo, '.claude', 'settings.local.json'), { skillOverrides: { 'proj-skill': 'on', 'some-bundled': 'off' }, enabledPlugins: { 'rplug@rmkt': false } });
  skill(path.join(L.repo, '.claude', 'skills', 'proj-skill'), 'proj');
  // Worktree: a .git file pointing into the main checkout, and back.
  fs.mkdirSync(L.wt, { recursive: true });
  write(path.join(L.wt, '.git'), `gitdir: ${path.join(L.repo, '.git', 'worktrees', 'wt')}\n`);
  write(path.join(L.repo, '.git', 'worktrees', 'wt', 'gitdir'), `${path.join(L.wt, '.git')}\n`);
  fs.mkdirSync(L.plain, { recursive: true });
  fs.mkdirSync(L.fromSession, { recursive: true });
  fs.mkdirSync(path.join(L.bad, '.git'), { recursive: true });
  write(path.join(L.bad, '.claude', 'settings.local.json'), { skillOverrides: { alpha: 'bogus' }, permissions: { deny: ['Bash'] } });
  fs.mkdirSync(L.temp, { recursive: true });
  fs.symlinkSync(L.repo, L.link);

  // Default account: user skills (one linked, one broken), a plugin with a skill.
  skill(path.join(L.pool, 'skills', 'alpha'), 'alpha');
  skill(path.join(L.pool, 'skills', 'dir-x'), 'fm-name');
  skill(path.join(home, 'elsewhere', 'linked-src'), 'linked-label');
  fs.symlinkSync(path.join(home, 'elsewhere', 'linked-src'), path.join(L.pool, 'skills', 'linked'));
  fs.symlinkSync(path.join(home, 'nowhere'), path.join(L.pool, 'skills', 'broken'));
  write(path.join(L.pool, 'settings.json'), { skillOverrides: { alpha: 'off' }, enabledPlugins: { 'rplug@rmkt': true }, env: { API_KEY: SECRET } });
  const install = path.join(L.pool, 'plugins', 'cache', 'rmkt', 'rplug', '0.0.1');
  write(path.join(install, '.claude-plugin', 'plugin.json'), { name: 'rplug', version: '0.0.1' });
  skill(path.join(install, 'skills', 'pskill'), 'pskill');
  write(path.join(L.pool, 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'rplug@rmkt': [{ scope: 'user', installPath: install, version: '0.0.1' }],
      'other@rmkt': [{ scope: 'local', installPath: install, version: '1.0.0', projectPath: L.plain }],
    },
  });
  write(path.join(home, '.claude.json'), {
    mcpServers: { db: { command: 'db', env: { K: SECRET } } },
    projects: { [L.link]: {}, [home]: {}, [L.gone]: {}, [L.temp]: {}, [L.bad]: {} },
  });
  // A session folder that no key names: its cwd is read from the transcript.
  write(path.join(L.pool, 'projects', '-odd-name', 's1.jsonl'), `${JSON.stringify({ type: 'user', cwd: L.fromSession })}\n`);

  // Profile "work": its own settings, no plugins, history in repo and worktree.
  write(path.join(L.work, '.claude.json'), { projects: { [L.repo]: { mcpServers: { x: { command: 'x', env: { K: SECRET } } } }, [L.plain]: {} } });
  write(path.join(L.work, 'settings.json'), { skillOverrides: { alpha: 'on' } });
  write(path.join(L.work, 'history.jsonl'), [
    { display: 'hi', timestamp: T_REPO, project: L.repo, sessionId: 'a' },
    { display: 'there', timestamp: T_WT, project: L.wt, sessionId: 'b' },
    'not json',
  ].map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-repos-')));
  tmpOutside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-repos-tmp-')));
  realHomedir = os.homedir;
  os.homedir = () => home;
  fixture();
});

afterEach(() => {
  os.homedir = realHomedir;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(tmpOutside, { recursive: true, force: true });
});

describe('discover', () => {
  it('groups spellings by realpath and ids each folder by sha256(realpath)', async () => {
    const list = await repos.discover({ live: noLive });
    const r = byPath(list, L.repo);
    expect(r.id).toBe(id(L.repo));
    expect(r.spellings).toEqual(expect.arrayContaining([L.repo, L.link]));
    expect(list.filter((x) => x.path === L.repo)).toHaveLength(1);
  });

  it('classifies repo, folder, worktree, missing, temp and home', async () => {
    const list = await repos.discover({ live: noLive });
    const kind = (p) => byPath(list, p).kind;
    expect(kind(L.repo)).toBe('repo');
    expect(kind(L.plain)).toBe('folder');
    expect(kind(L.wt)).toBe('worktree');
    expect(kind(L.gone)).toBe('missing');
    expect(kind(L.temp)).toBe('temp');
    expect(kind(home)).toBe('home');
    expect(byPath(list, home).readOnly).toMatch(/user settings/);
    expect(byPath(list, L.gone).readOnly).toBeTruthy();
    expect(byPath(list, L.repo).readOnly).toBe(null);
  });

  it('groups a worktree under its main checkout', async () => {
    const list = await repos.discover({ live: noLive });
    const wt = byPath(list, L.wt);
    expect(wt.main).toBe(L.repo);
    expect(wt.mainId).toBe(id(L.repo));
    expect(byPath(list, L.repo).worktrees).toEqual([{ id: id(L.wt), path: L.wt }]);
    expect(wt.hasLocalSettings).toBe(true);
  });

  it('does not trust a .git file whose worktree does not point back', async () => {
    write(path.join(L.repo, '.git', 'worktrees', 'wt', 'gitdir'), '/somewhere/else/.git\n');
    const list = await repos.discover({ live: noLive });
    expect(byPath(list, L.wt).kind).toBe('folder');
  });

  it('records which profiles used each folder and when, from history', async () => {
    const list = await repos.discover({ live: noLive });
    const r = byPath(list, L.repo);
    expect(r.profiles).toEqual(['default', 'work']);
    expect(r.lastUsed).toEqual({ profile: 'work', at: new Date(T_REPO).toISOString() });
    expect(byPath(list, L.wt).lastUsed.at).toBe(new Date(T_WT).toISOString());
    expect(list.indexOf(byPath(list, L.wt))).toBeLessThan(list.indexOf(r));
  });

  it('finds folders known only from a session file', async () => {
    const list = await repos.discover({ live: noLive });
    expect(byPath(list, L.fromSession)).toMatchObject({ kind: 'folder' });
  });

  it('counts local overrides and flags an invalid settings.local.json', async () => {
    const list = await repos.discover({ live: noLive });
    expect(byPath(list, L.repo)).toMatchObject({ hasLocalSettings: true, overrides: 3, invalidLocal: null });
    expect(byPath(list, L.plain)).toMatchObject({ hasLocalSettings: false, overrides: 0 });
    expect(byPath(list, L.bad).invalidLocal).toMatch(/Claude ignores this whole file.*bogus/);
  });

  it('attaches live sessions in the folder or its worktrees, best-effort', async () => {
    const live = async () => [{ pid: 7, profile: 'work', cwd: path.join(L.wt, 'src') }, { pid: 8, profile: 'work', cwd: null }];
    const list = await repos.discover({ live });
    expect(byPath(list, L.repo).sessions).toEqual([{ pid: 7, profile: 'work', cwd: path.join(L.wt, 'src') }]);
    expect(byPath(list, L.plain).sessions).toEqual([]);
    const broken = await repos.discover({ live: async () => { throw new Error('ps failed'); } });
    expect(byPath(broken, L.repo).sessions).toEqual([]);
  });

  it('never runs git', async () => {
    if (process.platform === 'win32') return;
    const bin = path.join(tmpOutside, 'bin');
    const marker = path.join(tmpOutside, 'git-ran');
    write(path.join(bin, 'git'), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
    fs.chmodSync(path.join(bin, 'git'), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
    try {
      await repos.discover({ live: noLive });
      repos.effective(L.wt, 'work');
    } finally {
      process.env.PATH = oldPath;
    }
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('inventory', () => {
  it('lists user skills by folder, following links, with the frontmatter name as label', () => {
    const inv = repos.inventory(id(L.repo), 'default');
    const user = Object.fromEntries(inv.skills.filter((s) => s.scope === 'user').map((s) => [s.key, s]));
    expect(Object.keys(user).sort()).toEqual(['alpha', 'broken', 'dir-x', 'linked']);
    expect(user['dir-x'].label).toBe('fm-name');
    expect(user.linked).toMatchObject({ label: 'linked-label', description: 'about linked-label' });
    expect(user.broken.broken).toBe(true);
  });

  it('lists project skills and plugin skills under their plugin', () => {
    const inv = repos.inventory(id(L.repo), 'default');
    expect(inv.skills.find((s) => s.key === 'proj-skill')).toMatchObject({ scope: 'project', label: 'proj' });
    expect(inv.skills.find((s) => s.scope === 'plugin')).toMatchObject({ key: 'rplug:pskill', plugin: 'rplug@rmkt' });
    expect(inv.plugins).toEqual([expect.objectContaining({ id: 'rplug@rmkt', installed: true, installedIn: ['default'], skills: ['rplug:pskill'] })]);
  });

  it('a plugin installed for another folder is not listed here', () => {
    expect(repos.inventory(id(L.repo), 'default').plugins.map((p) => p.id)).not.toContain('other@rmkt');
    expect(repos.inventory(id(L.plain), 'default').plugins.map((p) => p.id)).toContain('other@rmkt');
  });

  it('a profile without the plugin sees it as not installed, with no skills', () => {
    const inv = repos.inventory(id(L.repo), 'work');
    expect(inv.profile).toBe('work');
    expect(inv.plugins[0]).toMatchObject({ id: 'rplug@rmkt', installed: false, installedIn: ['default'], skills: [] });
    expect(inv.skills.some((s) => s.scope === 'plugin')).toBe(false);
  });

  it('a worktree without .claude uses the main checkout\'s project skills', () => {
    const inv = repos.inventory(L.wt, 'default');
    expect(inv.repo.kind).toBe('worktree');
    expect(inv.skills.some((s) => s.key === 'proj-skill')).toBe(true);
  });

  it('a subfolder of a repo is itself, with the git root as its main checkout', () => {
    const deep = path.join(L.repo, 'src', 'deep');
    fs.mkdirSync(deep, { recursive: true });
    expect(repos.inventory(deep).repo).toMatchObject({ path: deep, kind: 'subfolder', main: L.repo });
    expect(repos.inventory(L.wt).repo.path).toBe(L.wt);
  });

  it('a discovered subfolder resolves the same by path and by id, with its own and the root\'s skills', () => {
    const pkg = path.join(L.repo, 'pkg');
    skill(path.join(pkg, '.claude', 'skills', 'pkg-skill'), 'pkg');
    write(path.join(L.work, '.claude.json'), { projects: { [L.repo]: {}, [pkg]: {} } });
    const byPath = repos.inventory(pkg, 'default');
    const byId = repos.inventory(id(pkg), 'default');
    expect(byPath.repo).toEqual(byId.repo);
    expect(byPath.repo).toMatchObject({ path: pkg, kind: 'subfolder', main: L.repo });
    expect(byPath.skills.filter((s) => s.scope === 'project').map((s) => s.key)).toEqual(['pkg-skill', 'proj-skill']);
  });

  it('a worktree with its own .claude/skills lists only those', () => {
    skill(path.join(L.wt, '.claude', 'skills', 'wt-skill'), 'wt');
    expect(repos.inventory(L.wt, 'default').skills.filter((s) => s.scope === 'project').map((s) => s.key)).toEqual(['wt-skill']);
  });

  it.skipIf(process.platform === 'win32')('skips SKILL.md and settings files that are not plain files', async () => {
    const { execFileSync } = await import('node:child_process');
    const fifo = path.join(tmpOutside, 'fifo');
    execFileSync('mkfifo', [fifo]);
    fs.mkdirSync(path.join(L.repo, '.claude', 'skills', 'piped'), { recursive: true });
    fs.symlinkSync(fifo, path.join(L.repo, '.claude', 'skills', 'piped', 'SKILL.md'));
    fs.mkdirSync(path.join(L.plain, '.claude'), { recursive: true });
    fs.symlinkSync(fifo, path.join(L.plain, '.claude', 'settings.local.json'));
    const list = await repos.discover({ live: noLive });
    expect(byPath(list, L.plain).invalidLocal).toMatch(/not a plain file/);
    expect(repos.inventory(L.repo, 'default').skills.some((s) => s.key === 'piped')).toBe(false);
  });

  it('defaults to the profile that last used the folder, and rejects unknown ones', () => {
    expect(repos.inventory(L.repo).profile).toBe('work');
    expect(() => repos.inventory(L.repo, 'nope')).toThrow(/nope/);
    expect(() => repos.inventory('0123456789abcdef')).toThrow(/not found|No folder/i);
  });
});

describe('effective', () => {
  const row = (eff, key) => eff.skills.find((s) => s.key === key);

  it('local beats project beats user, per key', () => {
    const eff = repos.effective(id(L.repo), 'default');
    expect(row(eff, 'proj-skill')).toMatchObject({ values: { project: 'off', local: 'on' }, effective: 'on', source: 'local', locked: false });
    expect(row(eff, 'alpha')).toMatchObject({ values: { user: 'off', project: 'name-only' }, effective: 'name-only', source: 'project' });
    expect(row(eff, 'dir-x')).toMatchObject({ values: {}, effective: 'on', source: 'default' });
    expect(row(eff, 'some-bundled')).toMatchObject({ scope: 'other', effective: 'off', source: 'local' });
  });

  it('uses the chosen profile\'s user settings', () => {
    expect(row(repos.effective(id(L.repo), 'work'), 'alpha').values.user).toBe('on');
  });

  it('plugins: local false beats user true; plugin skills follow the plugin and are locked', () => {
    const eff = repos.effective(id(L.repo), 'default');
    expect(eff.plugins[0]).toMatchObject({ id: 'rplug@rmkt', values: { user: true, local: false }, effective: false, source: 'local', locked: false });
    expect(row(eff, 'rplug:pskill')).toMatchObject({ effective: 'off', locked: true, reason: expect.stringMatching(/plugin rplug@rmkt/) });
  });

  it('an invalid settings.local.json locks every row with Claude\'s reason', () => {
    const eff = repos.effective(L.bad, 'default');
    expect(eff.files.local.error).toMatch(/Claude ignores this whole file/);
    expect(row(eff, 'alpha')).toMatchObject({ values: { user: 'off' }, effective: 'off', locked: true, reason: expect.stringMatching(/bogus/) });
  });

  it('home is read-only', () => {
    const eff = repos.effective(home, 'default');
    expect(eff.repo.kind).toBe('home');
    expect(eff.skills.every((s) => s.locked)).toBe(true);
    expect(row(eff, 'alpha').reason).toMatch(/user settings/);
  });

  it('a worktree reads the main checkout\'s settings.local.json', () => {
    const eff = repos.effective(L.wt, 'default');
    expect(eff.files.local.path).toBe(path.join(L.repo, '.claude', 'settings.local.json'));
    expect(row(eff, 'proj-skill').effective).toBe('on');
  });

  it('a worktree reads its own settings.json, never the main checkout\'s', () => {
    const eff = repos.effective(L.wt, 'default');
    expect(eff.files.project.path).toBe(path.join(L.wt, '.claude', 'settings.json'));
    expect(row(eff, 'alpha')).toMatchObject({ values: { user: 'off' }, effective: 'off', source: 'user' });
  });

  it('a worktree with its own settings.local.json: both apply, the main checkout\'s wins', () => {
    write(path.join(L.wt, '.claude', 'settings.json'), { skillOverrides: { alpha: 'name-only' } });
    write(path.join(L.wt, '.claude', 'settings.local.json'), { skillOverrides: { 'proj-skill': 'off', 'dir-x': 'off' } });
    const eff = repos.effective(L.wt, 'default');
    expect(eff.files.own.path).toBe(path.join(L.wt, '.claude', 'settings.local.json'));
    expect(eff.files.local.path).toBe(path.join(L.repo, '.claude', 'settings.local.json'));
    expect(row(eff, 'proj-skill')).toMatchObject({ values: { own: 'off', local: 'on' }, effective: 'on', source: 'local' });
    expect(row(eff, 'dir-x')).toMatchObject({ values: { own: 'off' }, effective: 'off', source: 'own' });
    expect(row(eff, 'alpha')).toMatchObject({ effective: 'name-only', source: 'project' });
  });

  it('a worktree whose main checkout is home is read-only', async () => {
    const dot = path.join(home, 'dotwt');
    fs.mkdirSync(path.join(home, '.git', 'worktrees', 'dotwt'), { recursive: true });
    write(path.join(dot, '.git'), `gitdir: ${path.join(home, '.git', 'worktrees', 'dotwt')}\n`);
    write(path.join(home, '.git', 'worktrees', 'dotwt', 'gitdir'), `${path.join(dot, '.git')}\n`);
    write(path.join(L.work, '.claude.json'), { projects: { [dot]: {} } });
    const eff = repos.effective(dot, 'default');
    expect(eff.repo).toMatchObject({ kind: 'worktree', main: home, readOnly: expect.stringMatching(/home/) });
    expect(eff.skills.every((s) => s.locked)).toBe(true);
    expect(byPath(await repos.discover({ live: noLive }), dot).readOnly).toMatch(/home/);
  });

  it('enabledPlugins that is not an object of booleans makes Claude ignore the file', async () => {
    write(path.join(L.repo, '.claude', 'settings.local.json'), { enabledPlugins: 'x', skillOverrides: { alpha: 'on' } });
    expect(byPath(await repos.discover({ live: noLive }), L.repo).invalidLocal).toMatch(/enabledPlugins/);
    const eff = repos.effective(L.repo, 'default');
    expect(row(eff, 'alpha')).toMatchObject({ effective: 'name-only', locked: true });
  });

  it('never returns env, header or secret values', () => {
    for (const ref of [L.repo, L.plain, home]) {
      for (const p of ['default', 'work']) expect(JSON.stringify(repos.effective(ref, p))).not.toContain(SECRET);
    }
  });
});

describe('computeEffective (pure)', () => {
  const layer = (data) => ({ data, error: null });

  it('invalid user layer is ignored; values from it do not count', () => {
    const out = repos.computeEffective({
      layers: { user: { data: null, error: 'Claude ignores this whole file: x' }, project: layer({}), local: layer({ skillOverrides: { a: 'off' } }) },
      skills: [{ key: 'a', scope: 'user' }, { key: 'b', scope: 'user' }],
      plugins: [],
    });
    expect(out.skills.map((s) => [s.key, s.effective, s.source])).toEqual([['a', 'off', 'local'], ['b', 'on', 'default']]);
  });

  it('an installed plugin with no enabledPlugins entry is off; a missing one is n/a', () => {
    const out = repos.computeEffective({
      layers: { user: layer({}), project: layer({ enabledPlugins: { 'q@m': 'yes' } }), local: layer({}) },
      skills: [],
      plugins: [{ id: 'p@m', installed: true }, { id: 'q@m', installed: false }],
    });
    expect(out.plugins.map((p) => [p.id, p.effective, p.source])).toEqual([['p@m', false, 'default'], ['q@m', null, 'default']]);
  });

  it('keeps a list value in enabledPlugins and counts it as on', () => {
    const out = repos.computeEffective({
      layers: { user: layer({ enabledPlugins: { 'p@m': false } }), project: layer({}), local: layer({ enabledPlugins: { 'p@m': ['a', 'b'] } }) },
      skills: [{ key: 'p:s', scope: 'plugin', plugin: 'p@m' }],
      plugins: [{ id: 'p@m', installed: true }],
    });
    expect(out.plugins[0]).toMatchObject({ values: { user: false, local: ['a', 'b'] }, effective: true, source: 'local' });
    expect(out.skills[0].effective).toBe('on');
  });

  it('readOnly locks every row with its reason', () => {
    const out = repos.computeEffective({
      layers: { user: layer({}), project: layer({}), local: layer({}) },
      skills: [{ key: 'a', scope: 'user' }],
      plugins: [{ id: 'p@m', installed: true }],
      readOnly: 'nope',
    });
    expect(out.skills[0]).toMatchObject({ locked: true, reason: 'nope' });
    expect(out.plugins[0]).toMatchObject({ locked: true, reason: 'nope' });
  });
});

describe('cchost repos / repo', () => {
  let out;
  let realWrite;

  beforeEach(() => {
    out = '';
    realWrite = process.stdout.write;
    process.stdout.write = (s) => { out += s; return true; };
  });

  afterEach(() => {
    process.stdout.write = realWrite;
  });

  it('repos --json prints one JSON document with every folder', async () => {
    expect(await cli.run(['repos', '--json'])).toBe(0);
    const data = JSON.parse(out);
    expect(data.repos.map((r) => r.path)).toEqual(expect.arrayContaining([L.repo, L.wt, home, L.gone]));
    expect(out).not.toContain(SECRET);
  });

  it('repos prints a table with kind, profiles and overrides', async () => {
    expect(await cli.run(['repos'])).toBe(0);
    expect(out).toMatch(/~[\\/]code[\\/]repo\s+repo\s+default, work/);
    expect(out).toMatch(/~[\\/]code[\\/]wt\s+worktree/);
    expect(out).toMatch(/home \(read-only\)/);
    expect(out).toMatch(/invalid/);
  });

  it('repo <path> --profile --json prints skills and plugins with effective state', async () => {
    expect(await cli.run(['repo', L.repo, '--profile=default', '--json'])).toBe(0);
    const data = JSON.parse(out);
    expect(data.profile).toBe('default');
    expect(data.skills.find((s) => s.key === 'proj-skill').effective).toBe('on');
    expect(data.plugins[0].id).toBe('rplug@rmkt');
    expect(out).not.toContain(SECRET);
  });

  it('repo <id> prints the text view', async () => {
    expect(await cli.run(['repo', id(L.repo)])).toBe(0);
    expect(out).toContain('as work');
    expect(out).toContain('proj-skill');
    expect(out).toMatch(/rplug@rmkt.*not installed/);
    out = '';
    expect(await cli.run(['repo', id(L.repo), '--profile=default'])).toBe(0);
    expect(out).toMatch(/rplug:pskill.*locked to plugin rplug@rmkt/);
    expect(out).toContain('Applies to 1 worktree');
  });

  it('repo with an unknown folder fails', async () => {
    await expect(cli.run(['repo', path.join(home, 'no-such')])).rejects.toThrow(/No folder/);
  });
});

describe('mcp', () => {
  const install = () => path.join(L.pool, 'plugins', 'cache', 'rmkt', 'rplug', '0.0.1');
  const row = (eff, key) => eff.mcp.find((s) => s.key === key);
  let savedManaged;

  beforeEach(() => {
    savedManaged = process.env.CCHOST_MANAGED_SETTINGS;
    process.env.CCHOST_MANAGED_SETTINGS = path.join(tmpOutside, 'managed-settings.json');
    write(process.env.CCHOST_MANAGED_SETTINGS, { deniedMcpServers: [{ serverName: 'mgd' }] });
    write(path.join(home, '.claude.json'), {
      mcpServers: {
        db: { command: 'db', env: { K: SECRET } },
        userdenied: { command: 'u' },
        urlsrv: { type: 'sse', url: 'https://api.example.com/sse' },
        mgd: { command: 'm' },
        projsrv: { command: 'shadowed-by-project' },
      },
      projects: { [L.repo]: { mcpServers: { localsrv: { command: 'l', env: { K: SECRET } } }, disabledMcpServers: ['db'] }, [home]: {} },
    });
    write(path.join(L.repo, '.mcp.json'), {
      mcpServers: {
        projsrv: { type: 'http', url: `https://user:${SECRET}@h.example/mcp?token=${SECRET}`, headers: { Authorization: `Bearer ${SECRET}` } },
        hidden: { command: 'node', args: ['srv.js', '--api-key', SECRET] },
        mjoff: { command: 'mj' },
        teamdenied: { command: 't' },
      },
    });
    write(path.join(install(), '.mcp.json'), { plugsrv: { command: 'plug', env: { T: SECRET } } });
    write(path.join(L.pool, 'settings.json'), {
      enabledPlugins: { 'rplug@rmkt': true },
      deniedMcpServers: [{ serverName: 'userdenied' }],
      permissions: { deny: ['mcp__hidden'] },
    });
    write(path.join(L.repo, '.claude', 'settings.json'), { deniedMcpServers: [{ serverName: 'teamdenied' }], disabledMcpjsonServers: ['mjoff'], env: { TOKEN: SECRET } });
    write(path.join(L.repo, '.claude', 'settings.local.json'), {
      enabledPlugins: { 'rplug@rmkt': false },
      deniedMcpServers: [{ serverName: 'localsrv' }, { serverUrl: 'https://api.example.com/*' }, { serverCommand: ['keep', 'me'] }],
      enabledMcpjsonServers: ['projsrv', 'hidden'],
    });
  });

  afterEach(() => {
    process.env.CCHOST_MANAGED_SETTINGS = savedManaged;
  });

  it('lists user, local, project and plugin servers; local beats project beats user', () => {
    const eff = repos.effective(L.repo, 'default');
    expect(eff.mcp.map((s) => [s.key, s.scope])).toEqual([
      ['localsrv', 'local'],
      ['hidden', 'project'], ['mjoff', 'project'], ['projsrv', 'project'], ['teamdenied', 'project'],
      ['db', 'user'], ['mgd', 'user'], ['urlsrv', 'user'], ['userdenied', 'user'],
      ['plugin:rplug:plugsrv', 'plugin'],
    ]);
    expect(row(eff, 'plugin:rplug:plugsrv')).toMatchObject({ name: 'plugsrv', plugin: 'rplug@rmkt' });
    expect(row(eff, 'projsrv')).toMatchObject({ transport: 'http', headerKeys: ['Authorization'] });
  });

  it('a status per server, with locked reasons where a local file cannot win', () => {
    const eff = repos.effective(L.repo, 'default');
    const st = (k) => [row(eff, k).status, row(eff, k).effective, row(eff, k).locked];
    expect(st('localsrv')).toEqual(['denied', 'off', false]);
    expect(row(eff, 'localsrv').values).toEqual({ local: 'off' });
    expect(row(eff, 'localsrv').ifInherit).toBe('on');
    expect(st('userdenied')).toEqual(['denied-locked', 'off', true]);
    expect(row(eff, 'userdenied').reason).toMatch(/user settings.*can't undo/);
    expect(st('teamdenied')).toEqual(['denied-locked', 'off', true]);
    expect(row(eff, 'teamdenied').reason).toMatch(/team/);
    expect(st('mgd')).toEqual(['denied-locked', 'off', true]);
    expect(row(eff, 'mgd').reason).toMatch(/managed/);
    expect(st('urlsrv')).toEqual(['denied', 'off', true]);
    expect(row(eff, 'urlsrv').reason).toMatch(/serverUrl/);
    expect(st('db')).toEqual(['disabled-for-project', 'off', false]);
    expect(st('mjoff')).toEqual(['disabled-for-project', 'off', false]);
    expect(st('hidden')).toEqual(['tools-hidden', 'on', false]);
    expect(st('projsrv')).toEqual(['on', 'on', false]);
    expect(st('plugin:rplug:plugsrv')).toEqual(['plugin-off', 'off', false]);
    expect(row(eff, 'plugin:rplug:plugsrv').ifPluginOn).toBe('on');
    expect(row(eff, 'db').ifPluginOn).toBeUndefined();
  });

  it('a deny entry with more than one of serverName, serverUrl, serverCommand counts for nothing, as in Claude', () => {
    write(path.join(L.repo, '.claude', 'settings.local.json'), { deniedMcpServers: [{ serverName: 'localsrv', serverUrl: 'x' }, 'junk', { serverName: 'projsrv', note: 1 }] });
    const eff = repos.effective(L.repo, 'default');
    expect(row(eff, 'localsrv').status).toBe('on');
    expect(row(eff, 'projsrv').status).toBe('denied');
  });

  it('a serverCommand entry matches the exact command line', () => {
    write(path.join(L.repo, '.claude', 'settings.local.json'), { deniedMcpServers: [{ serverCommand: ['node', 'srv.js', '--api-key', SECRET] }, { serverCommand: ['mj'] }] });
    const eff = repos.effective(L.repo, 'default');
    expect(row(eff, 'hidden')).toMatchObject({ status: 'denied', locked: true });
    expect(row(eff, 'mjoff')).toMatchObject({ status: 'denied', locked: true });
    expect(row(eff, 'teamdenied').status).toBe('denied-locked');
  });

  it('another profile sees its own local servers and no uninstalled plugin servers', () => {
    const eff = repos.effective(L.repo, 'work');
    expect(row(eff, 'x')).toMatchObject({ scope: 'local', status: 'on' });
    expect(row(eff, 'plugin:rplug:plugsrv')).toBeUndefined();
    expect(row(eff, 'db')).toBeUndefined();
  });

  it('a worktree uses the main checkout\'s local servers and its own .mcp.json', () => {
    write(path.join(L.wt, '.mcp.json'), { mcpServers: { wtsrv: { command: 'w' } } });
    const keys = repos.effective(L.wt, 'default').mcp.map((s) => s.key);
    expect(keys).toContain('localsrv');
    expect(keys).toContain('wtsrv');
    expect(keys).not.toContain('teamdenied');
  });

  it('plugin.json mcpServers, inline or as a file in the plugin', () => {
    write(path.join(install(), '.claude-plugin', 'plugin.json'), { name: 'rplug', mcpServers: { inline: { command: 'i' } } });
    expect(repos.effective(L.repo, 'default').mcp.filter((s) => s.scope === 'plugin').map((s) => s.key)).toEqual(['plugin:rplug:inline']);
    write(path.join(install(), 'servers.json'), { mcpServers: { fromfile: { command: 'f' } } });
    write(path.join(install(), '.claude-plugin', 'plugin.json'), { name: 'rplug', mcpServers: './servers.json' });
    expect(repos.effective(L.repo, 'default').mcp.filter((s) => s.scope === 'plugin').map((s) => s.key)).toEqual(['plugin:rplug:fromfile']);
    write(path.join(install(), '.claude-plugin', 'plugin.json'), { name: 'rplug', mcpServers: '../../../../../../.claude.json' });
    expect(repos.effective(L.repo, 'default').mcp.filter((s) => s.scope === 'plugin')).toEqual([]);
  });

  it('a .mcp.json Claude cannot read is skipped', () => {
    write(path.join(L.repo, '.mcp.json'), '{ nope');
    expect(repos.effective(L.repo, 'default').mcp.some((s) => s.scope === 'project')).toBe(false);
  });

  it('home is read-only for MCP too', () => {
    expect(repos.effective(home, 'default').mcp.every((s) => s.locked)).toBe(true);
  });

  it.skipIf(!paths.CASE_INSENSITIVE)('finds the .claude.json entry under another spelling of the folder', () => {
    const spelled = process.platform === 'win32' ? L.repo.replace(/\\/g, '/') : L.repo.toUpperCase();
    write(path.join(home, '.claude.json'), { projects: { [spelled]: { mcpServers: { localsrv: { command: 'l' } }, disabledMcpServers: ['localsrv'] } } });
    write(path.join(L.repo, '.claude', 'settings.local.json'), {});
    expect(row(repos.effective(L.repo, 'default'), 'localsrv')).toMatchObject({ scope: 'local', status: 'disabled-for-project' });
  });

  it('a server outside allowedMcpServers is off and locked', () => {
    write(process.env.CCHOST_MANAGED_SETTINGS, { allowedMcpServers: [{ serverName: 'db' }] });
    write(path.join(L.repo, '.claude', 'settings.local.json'), { enabledMcpjsonServers: ['projsrv'] });
    const eff = repos.effective(L.repo, 'default');
    expect(row(eff, 'projsrv')).toMatchObject({ status: 'not-allowed', effective: 'off', locked: true });
    expect(row(eff, 'projsrv').reason).toMatch(/allowedMcpServers/);
    expect(row(eff, 'db').status).toBe('disabled-for-project');
    expect(row(eff, 'mgd').status).toBe('not-allowed');
    expect(row(eff, 'urlsrv').status).toBe('not-allowed');
  });

  it('allowedMcpServers: lists from every file add up, serverCommand and serverUrl entries bind their type', () => {
    write(process.env.CCHOST_MANAGED_SETTINGS, { allowedMcpServers: [{ serverCommand: ['u'] }] });
    write(path.join(L.repo, '.claude', 'settings.local.json'), { allowedMcpServers: [{ serverName: 'mgd' }, { serverName: 'projsrv' }, { serverUrl: 'https://nomatch.example/*' }], enabledMcpjsonServers: ['projsrv'] });
    const eff = repos.effective(L.repo, 'default');
    expect(row(eff, 'mgd').status).toBe('not-allowed');
    expect(row(eff, 'projsrv').status).toBe('not-allowed');
    expect(row(eff, 'userdenied').status).toBe('denied-locked');
    write(process.env.CCHOST_MANAGED_SETTINGS, { allowedMcpServers: [{ serverUrl: 'https://api.example.com/*' }] });
    write(path.join(L.repo, '.claude', 'settings.local.json'), { allowedMcpServers: [{ serverName: 'mgd' }] });
    expect(row(repos.effective(L.repo, 'default'), 'urlsrv').status).toBe('on');
    expect(row(repos.effective(L.repo, 'default'), 'mgd').status).toBe('on');
    write(process.env.CCHOST_MANAGED_SETTINGS, { allowedMcpServers: [], allowManagedMcpServersOnly: true });
    expect(row(repos.effective(L.repo, 'default'), 'mgd').status).toBe('not-allowed');
  });

  it('a server denied here and outside allowedMcpServers stays off once the deny is removed', () => {
    write(process.env.CCHOST_MANAGED_SETTINGS, { allowedMcpServers: [{ serverName: 'db' }] });
    write(path.join(L.repo, '.claude', 'settings.local.json'), { deniedMcpServers: [{ serverName: 'mgd' }] });
    expect(row(repos.effective(L.repo, 'default'), 'mgd')).toMatchObject({ status: 'denied', locked: false, ifInherit: 'not-allowed' });
  });

  it('a .mcp.json server waits for approval until enabled', () => {
    write(path.join(L.repo, '.claude', 'settings.local.json'), {});
    const st = () => row(repos.effective(L.repo, 'default'), 'projsrv');
    expect(st()).toMatchObject({ status: 'pending-approval', effective: 'off', locked: false });
    write(path.join(L.repo, '.claude', 'settings.local.json'), { enableAllProjectMcpServers: true });
    expect(st().status).toBe('on');
    write(path.join(L.repo, '.claude', 'settings.local.json'), { enableAllProjectMcpServers: true, disabledMcpjsonServers: ['projsrv'] });
    expect(st().status).toBe('disabled-for-project');
  });

  it('a serverUrl pattern full of stars cannot stall the check', () => {
    write(path.join(L.repo, '.claude', 'settings.json'), { deniedMcpServers: [{ serverUrl: 'h*a*a*a*a*a*a*a*a*a*a*a*a*b' }] });
    write(path.join(L.repo, '.mcp.json'), { mcpServers: { slow: { type: 'http', url: `h${'a'.repeat(40)}` }, fast: { type: 'http', url: `h${'a'.repeat(40)}b` } } });
    write(path.join(L.repo, '.claude', 'settings.local.json'), { enabledMcpjsonServers: ['slow', 'fast'] });
    const t = Date.now();
    const eff = repos.effective(L.repo, 'default');
    expect(Date.now() - t).toBeLessThan(1000);
    expect(row(eff, 'slow').status).toBe('on');
    expect(row(eff, 'fast').status).toBe('denied-locked');
  });

  it('counts deniedMcpServers names as overrides', async () => {
    const r = byPath(await repos.discover({ live: noLive }), L.repo);
    expect(r.overrides).toBe(2);
  });

  it('never returns env, header, arg or URL secrets: effective, CLI --json and text', async () => {
    for (const p of ['default', 'work']) expect(JSON.stringify(repos.effective(L.repo, p))).not.toContain(SECRET);
    expect(JSON.stringify(repos.inventory(L.repo, 'default'))).not.toContain(SECRET);
    let out = '';
    const realWrite = process.stdout.write;
    process.stdout.write = (s) => { out += s; return true; };
    try {
      expect(await cli.run(['repo', L.repo, '--profile=default', '--json'])).toBe(0);
      expect(JSON.parse(out).mcp.length).toBe(10);
      expect(await cli.run(['repo', L.repo, '--profile=default'])).toBe(0);
    } finally {
      process.stdout.write = realWrite;
    }
    expect(out).not.toContain(SECRET);
    expect(out).toMatch(/MCP servers/);
    expect(out).toMatch(/plugin:rplug:plugsrv.*plugin off/);
    expect(out).toMatch(/teamdenied.*denied by team/);
  });
});
