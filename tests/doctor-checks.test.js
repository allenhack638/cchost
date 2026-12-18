import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import cli from '../lib/cli/index.js';
import doctor from '../lib/doctor.js';
import settings from '../lib/settings.js';
import accounts from '../lib/accounts.js';
import actions from '../lib/actions.js';
import updateLib from '../lib/update.js';

const isWin = process.platform === 'win32';

let home;
let realHomedir;
const savedEnv = {};

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-dchk-')));
  realHomedir = os.homedir;
  os.homedir = () => home;
  for (const k of ['CCHOST_TEST_KEYCHAIN', 'CCHOST_TEST_KEYCHAIN_LOG']) savedEnv[k] = process.env[k];
});

afterEach(() => {
  os.homedir = realHomedir;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

const pool = () => path.join(home, '.claude');
const profileDir = (name) => path.join(home, '.claude-profiles', name);

function writeJson(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  if (mode !== undefined) fs.chmodSync(file, mode);
}

function makeProfile(name, { claudeJson, sharedSettings = true } = {}) {
  const dir = profileDir(name);
  fs.mkdirSync(dir, { recursive: true });
  if (claudeJson) writeJson(path.join(dir, '.claude.json'), claudeJson, 0o600);
  if (sharedSettings) {
    if (!fs.existsSync(path.join(pool(), 'settings.json'))) writeJson(path.join(pool(), 'settings.json'), {});
    // Windows shares by hard link (no symlinks without Developer Mode).
    if (isWin) fs.linkSync(path.join(pool(), 'settings.json'), path.join(dir, 'settings.json'));
    else fs.symlinkSync(path.join(pool(), 'settings.json'), path.join(dir, 'settings.json'));
  }
  return dir;
}

function capture(fn) {
  let out = '';
  const orig = process.stdout.write;
  process.stdout.write = (s) => { out += s; return true; };
  return Promise.resolve().then(fn).finally(() => { process.stdout.write = orig; }).then((code) => ({ code, out }));
}

const keychainHash = (dir) => crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8);

function fakeKeychain(services) {
  const f = path.join(home, 'keychain.txt');
  fs.writeFileSync(f, services.map((s) => `${s}\n`).join(''));
  process.env.CCHOST_TEST_KEYCHAIN = f;
  process.env.CCHOST_TEST_KEYCHAIN_LOG = path.join(home, 'keychain.log');
}

describe('doctor text output', () => {
  const r = (group, name, status, message) => ({ group, name, status, message, fix: null });

  it('prints every group, unknown ones after the known order', () => {
    const results = [
      r('Zeta', 'z check', 'warn', 'z'),
      r('Environment', 'e check', 'warn', 'e'),
      r('Profiles', 'p check', 'warn', 'p'),
      r('MCP', 'm check', 'warn', 'm'),
      r('Agent', 'a check', 'warn', 'a'),
      r('Search', 's check', 'warn', 's'),
    ];
    const text = doctor.formatText(results, { verbose: true });
    for (const g of ['Zeta', 'Environment', 'Profiles', 'MCP', 'Agent', 'Search']) expect(text).toContain(`${g}\n`);
    expect(text.indexOf('Environment')).toBeLessThan(text.indexOf('Zeta'));
  });

  it('hides passing checks by default and ends with a one-line summary', () => {
    const results = [r('Environment', 'fine', 'ok', 'good'), r('Environment', 'also fine', 'ok', 'good'), r('Accounts', 'note', 'info', 'fyi')];
    const text = doctor.formatText(results);
    expect(text).not.toContain('fine');
    expect(text).toContain('note: fyi');
    expect(text).toMatch(/2 checks OK, 1 note/);
  });

  it('--verbose shows passing checks too', () => {
    const results = [r('Environment', 'fine', 'ok', 'good')];
    expect(doctor.formatText(results, { verbose: true })).toContain('fine: good');
    expect(doctor.formatText(results)).toBe('1 check OK\n');
  });

  it('summary counts warnings and errors', () => {
    const results = [r('A', 'a', 'ok', ''), r('A', 'b', 'warn', ''), r('A', 'c', 'error', ''), r('A', 'd', 'warn', '')];
    expect(doctor.summaryLine(results)).toBe('1 check OK, 2 warnings, 1 error');
  });

  it('cchost doctor prints a short healthy report; --verbose prints all; info never fails', async () => {
    const quiet = await capture(() => cli.run(['doctor']));
    const loud = await capture(() => cli.run(['doctor', '--verbose']));
    expect(loud.out.split('\n').length).toBeGreaterThan(quiet.out.split('\n').length);
    expect(loud.out).toContain('Node.js version');
    // A passing check is hidden; this runtime's Node may itself lack the fixes.
    if (doctor.checkNodeVersion().status === 'ok') expect(quiet.out).not.toContain('Node.js version');
    else expect(quiet.out).toContain('missing security fixes');
    expect(quiet.out).toMatch(/\d+ checks? OK/);
    const json = await capture(() => cli.run(['doctor', '--json']));
    const parsed = JSON.parse(json.out);
    expect(parsed.checks.some((c) => c.name === 'Node.js version')).toBe(true);
  });

  it('info does not change the exit code', () => {
    expect(doctor.exitCode([r('A', 'a', 'info', '')])).toBe(0);
  });
});

describe('settings validator', () => {
  it('accepts the documented skillOverrides states', () => {
    for (const v of ['on', 'off', 'name-only', 'user-invocable-only']) expect(settings.problem({ skillOverrides: { x: v } })).toBe(null);
    expect(settings.problem({})).toBe(null);
  });

  it('names the first bad value', () => {
    expect(settings.problem({ skillOverrides: { good: 'off', bad: 'disabled' } })).toMatch(/skillOverrides "bad" is "disabled"/);
    expect(settings.problem({ skillOverrides: ['x'] })).toMatch(/skillOverrides/);
    expect(settings.problem({ skillOverrides: { x: false } })).toMatch(/skillOverrides "x"/);
    expect(settings.problem({ enabledPlugins: { 'a@b': true, 'c@d': false, 'e@f': ['x'] } })).toBe(null);
    expect(settings.problem({ enabledPlugins: 'x' })).toMatch(/enabledPlugins/);
    expect(settings.problem({ enabledPlugins: { 'a@b': null } })).toMatch(/enabledPlugins "a@b"/);
    expect(settings.problem({ enabledPlugins: { 'a@b': 'yes' } })).toMatch(/enabledPlugins "a@b"/);
  });

  it('lists every settings file once, by file identity', () => {
    makeProfile('a');
    makeProfile('b');
    writeJson(path.join(profileDir('b'), 'settings.local.json'), {});
    const files = settings.knownFiles().map((f) => f.file);
    if (!isWin) expect(files.filter((f) => f.endsWith(path.join('.claude', 'settings.json'))).length + files.filter((f) => /[\\/](a|b)[\\/]settings\.json$/.test(f)).length).toBe(1);
    expect(files).toContain(path.join(profileDir('b'), 'settings.local.json'));
  });

  it('doctor fails a file Claude would ignore, and passes good ones', () => {
    writeJson(path.join(pool(), 'settings.json'), { skillOverrides: { x: 'off' } });
    writeJson(path.join(pool(), 'settings.local.json'), { skillOverrides: { y: 'hidden' } });
    const checks = doctor.checkSettingsFiles();
    const bad = checks.find((c) => c.status === 'error');
    expect(bad.message).toMatch(/^Claude is ignoring this whole file: skillOverrides "y" is "hidden"/);
    expect(bad.name).toContain('settings.local.json');
    expect(checks.filter((c) => c.status === 'error')).toHaveLength(1);
  });

  it('reports invalid JSON the same way', () => {
    fs.mkdirSync(pool(), { recursive: true });
    fs.writeFileSync(path.join(pool(), 'settings.json'), '{ nope');
    const bad = doctor.checkSettingsFiles().find((c) => c.status === 'error');
    expect(bad.message).toMatch(/Claude is ignoring this whole file: not valid JSON/);
  });

  it.skipIf(isWin)('reports a settings path that is not a plain file instead of hanging on it', async () => {
    const { execFileSync } = await import('node:child_process');
    const fifo = path.join(home, 'fifo');
    execFileSync('mkfifo', [fifo]);
    fs.mkdirSync(pool(), { recursive: true });
    fs.symlinkSync(fifo, path.join(pool(), 'settings.json'));
    expect(settings.read(path.join(pool(), 'settings.json'))).toEqual({ error: 'not a plain file' });
    const bad = doctor.checkSettingsFiles().find((c) => c.status === 'error');
    expect(bad.message).toMatch(/Claude is ignoring this whole file: not a plain file/);
    const target = settings.selfUpdateTargets().find((t) => t.file === path.join(pool(), 'settings.json'));
    expect(target.invalid).toBe(true);
  });
});

describe('Claude self-update check and autoupdate-off', () => {
  it('stays quiet with nothing set up', () => {
    expect(doctor.checkSelfUpdate()).toBe(null);
  });

  it('warns when a settings file lets Claude update itself, and the fix writes only DISABLE_AUTOUPDATER', async () => {
    makeProfile('a');
    const priv = makeProfile('work', { sharedSettings: false });
    writeJson(path.join(priv, 'settings.json'), { env: { FOO: 'bar' }, permissions: { deny: ['x'] } });
    const check = doctor.checkSelfUpdate();
    expect(check.status).toBe('warn');
    expect(check.message).toMatch(/cmux, plain claude, VS Code/);
    expect(check.fix.safe).toBe(true);

    const preview = actions.ACTIONS['autoupdate-off']({}, { dryRun: true });
    expect(preview.filter((l) => l.kind === 'change')).toHaveLength(2);
    expect(fs.readFileSync(path.join(priv, 'settings.json'), 'utf8')).not.toContain('DISABLE_AUTOUPDATER');

    let out = '';
    await check.fix.apply((t) => { out += t; });
    const data = JSON.parse(fs.readFileSync(path.join(priv, 'settings.json'), 'utf8'));
    expect(data).toEqual({ env: { FOO: 'bar', DISABLE_AUTOUPDATER: '1' }, permissions: { deny: ['x'] } });
    expect(JSON.parse(fs.readFileSync(path.join(pool(), 'settings.json'), 'utf8')).env).toEqual({ DISABLE_AUTOUPDATER: '1' });
    if (!isWin) expect(fs.lstatSync(path.join(profileDir('a'), 'settings.json')).isSymbolicLink()).toBe(true);
    for (const f of [path.join(priv, 'settings.json'), path.join(pool(), 'settings.json')]) expect(fs.readFileSync(f, 'utf8')).not.toContain('DISABLE_UPDATES');
    expect(out).toMatch(/cchost restore/);
    expect(doctor.checkSelfUpdate().status).toBe('ok');
    expect(actions.ACTIONS['autoupdate-off']({}, { dryRun: true }).every((l) => l.kind === 'same')).toBe(true);
  });

  it('records settings.json in the preview so a changed file makes apply stale', async () => {
    makeProfile('a');
    const { createRequire } = await import('node:module');
    const jsonfile = createRequire(import.meta.url)('../lib/jsonfile.js');
    const file = path.join(pool(), 'settings.json');
    const { expect: seen } = await jsonfile.recordReads(() => actions.ACTIONS['autoupdate-off']({}, { dryRun: true }));
    const key = Object.keys(seen).find((k) => k.endsWith(path.join('.claude', 'settings.json')));
    expect(key).toBeTruthy();
    writeJson(file, { theme: 'dark' });
    expect(() => jsonfile.checkExpect(seen)).toThrow(/changed since the preview/);
  });

  it('is offered by doctor --fix and in the UI fix list', async () => {
    makeProfile('a');
    const ui = actions.doctorChecks().find((c) => c.name === 'Claude self-update');
    expect(ui.fixable).toBe(true);
    await capture(() => cli.run(['doctor', '--fix']));
    expect(JSON.parse(fs.readFileSync(path.join(pool(), 'settings.json'), 'utf8')).env.DISABLE_AUTOUPDATER).toBe('1');
  });

  it.skipIf(isWin)('a settings.json linked outside ~/.claude* is named, left alone, and never breaks doctor --fix', async () => {
    const dotfiles = path.join(home, 'dotfiles', 'settings.json');
    writeJson(dotfiles, { env: { FOO: 'bar' } });
    fs.mkdirSync(pool(), { recursive: true });
    fs.symlinkSync(dotfiles, path.join(pool(), 'settings.json'));
    makeProfile('a');
    const check = doctor.checkSelfUpdate();
    expect(check.status).toBe('warn');
    expect(check.message).toMatch(/DISABLE_AUTOUPDATER/);
    expect(check.fix).toBeFalsy();
    const preview = actions.ACTIONS['autoupdate-off']({}, { dryRun: true });
    expect(preview.some((l) => l.kind === 'change')).toBe(false);
    expect(preview.some((l) => l.kind === 'warn' && /outside/.test(l.text))).toBe(true);
    const { code } = await capture(() => cli.run(['doctor', '--fix']));
    expect(code).not.toBe(undefined);
    expect(fs.readFileSync(dotfiles, 'utf8')).not.toContain('DISABLE_AUTOUPDATER');
  });

  it.skipIf(isWin)('with a private settings.json too, the fix covers it and skips the outside one', async () => {
    const dotfiles = path.join(home, 'dotfiles', 'settings.json');
    writeJson(dotfiles, {});
    fs.mkdirSync(pool(), { recursive: true });
    fs.symlinkSync(dotfiles, path.join(pool(), 'settings.json'));
    const priv = makeProfile('work', { sharedSettings: false });
    writeJson(path.join(priv, 'settings.json'), {});
    const check = doctor.checkSelfUpdate();
    expect(check.fix.safe).toBe(true);
    await check.fix.apply(() => {});
    expect(JSON.parse(fs.readFileSync(path.join(priv, 'settings.json'), 'utf8')).env.DISABLE_AUTOUPDATER).toBe('1');
    expect(fs.readFileSync(dotfiles, 'utf8')).not.toContain('DISABLE_AUTOUPDATER');
    expect(doctor.checkSelfUpdate().fix).toBeFalsy();
  });

  it('a settings.json holding [] or null is left alone and never blocks the other files', async () => {
    makeProfile('a');
    const arr = makeProfile('arr', { sharedSettings: false });
    const nul = makeProfile('nul', { sharedSettings: false });
    fs.writeFileSync(path.join(arr, 'settings.json'), '[]');
    fs.writeFileSync(path.join(nul, 'settings.json'), 'null');
    const targets = settings.selfUpdateTargets();
    expect(targets.filter((t) => t.invalid)).toHaveLength(2);
    const preview = actions.ACTIONS['autoupdate-off']({}, { dryRun: true });
    expect(preview.filter((l) => l.kind === 'change')).toHaveLength(1);
    expect(preview.filter((l) => l.kind === 'warn')).toHaveLength(2);
    const check = doctor.checkSelfUpdate();
    await check.fix.apply(() => {});
    expect(JSON.parse(fs.readFileSync(path.join(pool(), 'settings.json'), 'utf8')).env.DISABLE_AUTOUPDATER).toBe('1');
    expect(fs.readFileSync(path.join(arr, 'settings.json'), 'utf8')).toBe('[]');
    expect(fs.readFileSync(path.join(nul, 'settings.json'), 'utf8')).toBe('null');
  });

  it('plain doctor never writes it', async () => {
    makeProfile('a');
    await capture(() => cli.run(['doctor']));
    expect(fs.readFileSync(path.join(pool(), 'settings.json'), 'utf8')).not.toContain('DISABLE_AUTOUPDATER');
  });
});

describe('newer Claude available', () => {
  it('reads the cache only and gives a command hint, no automatic fix', () => {
    expect(doctor.checkNewerClaude('2.1.300')).toBe(null);
    updateLib.writeCache({ claudeLatest: '2.1.400', checkedAt: Date.now() });
    const c = doctor.checkNewerClaude('2.1.300');
    expect(c.status).toBe('info');
    expect(c.message).toMatch(/2\.1\.400.*2\.1\.300/);
    expect(c.fix.cmd).toBe('cchost update claude');
    expect(c.fix.apply).toBe(null);
    expect(doctor.checkNewerClaude('2.1.400')).toBe(null);
    expect(doctor.checkNewerClaude(null)).toBe(null);
  });
});

describe('Accounts', () => {
  const acct = (uuid, org = 'org-1') => ({ oauthAccount: { accountUuid: uuid, organizationUuid: org, emailAddress: `${uuid}@example.com` } });

  it('derives the Keychain service from the config dir', () => {
    expect(accounts.keychainService(path.join(home, '.claude'), true)).toBe('Claude Code-credentials');
    const d = profileDir('p1');
    expect(accounts.keychainService(d)).toBe(`Claude Code-credentials-${keychainHash(d)}`);
  });

  it('warns when two profiles hold the same account and org', () => {
    makeProfile('a', { claudeJson: acct('u1') });
    makeProfile('b', { claudeJson: acct('u1') });
    makeProfile('c', { claudeJson: acct('u1', 'org-2') });
    const dup = doctor.checkAccounts('linux').find((c) => /same account/.test(c.message));
    expect(dup.status).toBe('warn');
    expect(dup.message).toMatch(/"a" and "b"/);
    expect(dup.message).not.toMatch(/"c"/);
  });

  it.skipIf(isWin)('macOS: reads Keychain attributes only and reports both mismatches', () => {
    const a = makeProfile('a', { claudeJson: acct('u1') });
    const b = makeProfile('b', { claudeJson: {} });
    const c = makeProfile('c', { claudeJson: acct('u3') });
    fakeKeychain([accounts.keychainService(b), accounts.keychainService(c), 'Claude Code-credentials-deadbeef']);
    const checks = doctor.checkAccounts('darwin');
    const msg = (n) => checks.filter((x) => x.name.includes(`"${n}"`)).map((x) => `${x.status}: ${x.message}`).join('\n');
    expect(msg('a')).toMatch(/warn: .*no stored login/);
    expect(msg('b')).toMatch(/warn: .*stored login but no account/);
    expect(msg('c')).not.toMatch(/warn/);
    const orphan = checks.find((x) => /match(es)? no cchost profile/.test(x.message));
    expect(orphan.status).toBe('info');
    expect(orphan.fix && orphan.fix.apply).toBeFalsy();
    const log = fs.readFileSync(process.env.CCHOST_TEST_KEYCHAIN_LOG, 'utf8');
    expect(log).toContain(`find-generic-password -s ${accounts.keychainService(a)}`);
    expect(log).not.toMatch(/(^|\s)-[wg](\s|$)/m);
    expect(log).not.toMatch(/dump-keychain.*-d/);
  });

  it.skipIf(isWin)('macOS: the default account uses the plain service name', () => {
    writeJson(path.join(home, '.claude.json'), {}, 0o600);
    fs.mkdirSync(pool(), { recursive: true });
    fakeKeychain(['Claude Code-credentials']);
    const checks = doctor.checkAccounts('darwin');
    expect(checks.find((x) => x.name.includes('default')).message).toMatch(/stored login but no account/);
  });

  it.skipIf(isWin)('macOS: skips the login check when security cannot run', () => {
    makeProfile('a', { claudeJson: acct('u1') });
    const saved = process.env.CCHOST_SECURITY_BIN;
    process.env.CCHOST_SECURITY_BIN = path.join(home, 'empty', 'security');
    try {
      const checks = doctor.checkAccounts('darwin');
      expect(checks.some((x) => x.status === 'warn')).toBe(false);
      expect(checks.some((x) => x.status === 'info' && /Keychain/.test(x.message))).toBe(true);
    } finally {
      process.env.CCHOST_SECURITY_BIN = saved;
    }
  });

  it('Linux: checks the credentials file instead', () => {
    makeProfile('a', { claudeJson: acct('u1') });
    const b = makeProfile('b', { claudeJson: acct('u2') });
    fs.writeFileSync(path.join(b, '.credentials.json'), '{}');
    const checks = doctor.checkAccounts('linux');
    expect(checks.find((x) => x.name.includes('"a"')).message).toMatch(/no stored login/);
    expect(checks.filter((x) => x.name.includes('"b"') && x.status === 'warn')).toHaveLength(0);
  });

  it.skipIf(isWin)('warns about a .claude.json others can read and fixes it with chmod 600', async () => {
    const a = makeProfile('a', { claudeJson: acct('u1') });
    fs.chmodSync(path.join(a, '.claude.json'), 0o644);
    const c = doctor.checkAccounts('linux').find((x) => /readable by other users/.test(x.message));
    expect(c.status).toBe('warn');
    expect(c.fix.safe).toBe(true);
    await c.fix.apply(() => {});
    expect(fs.statSync(path.join(a, '.claude.json')).mode & 0o777).toBe(0o600);
  });

  it('skips the mode check on Windows, where every file reads as 666', () => {
    const a = makeProfile('a', { claudeJson: acct('u1') });
    fs.chmodSync(path.join(a, '.claude.json'), 0o644);
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(doctor.checkAccounts('linux').some((x) => /readable by other users/.test(x.message))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', real);
    }
  });

  it('skips endpoint profiles for login checks', () => {
    const e = makeProfile('e');
    fs.writeFileSync(path.join(e, '.cc-env.json'), JSON.stringify({ base_url: 'https://x' }));
    writeJson(path.join(e, '.claude.json'), {}, 0o600);
    expect(doctor.checkAccounts('linux').filter((x) => x.status === 'warn')).toHaveLength(0);
  });
});
