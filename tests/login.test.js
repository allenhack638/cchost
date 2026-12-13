import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import keychain from '../lib/keychain.js';
import login from '../lib/login.js';
import backup from '../lib/backup.js';
import actions from '../lib/actions.js';
import cli from '../lib/cli/index.js';
import { createRequire } from 'node:module';
import { vi } from 'vitest';

const isWin = process.platform === 'win32';
const FAKE = path.join(__dirname, 'helpers', 'fake-security.cjs');
const TOKEN_A = 'sk-ant-ort01-AAAAsecretAAAA';
const TOKEN_B = 'sk-ant-ort01-BBBBsecretBBBB';
const ENV_KEYS = ['PATH', 'CCHOST_KEYCHAIN', 'FAKE_SEC_STORE', 'FAKE_SEC_LOG', 'FAKE_SEC_FAULTS', 'CCHOST_SECURITY_BIN'];

let home;
let realHomedir;
let saved;
const none = async () => [];

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-login-')));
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
const claudeJson = (name) => JSON.parse(fs.readFileSync(path.join(dirOf(name), '.claude.json'), 'utf8'));
const loginJson = (token, extra = {}) => JSON.stringify({ claudeAiOauth: { accessToken: `${token}-access`, refreshToken: token, expiresAt: 1, scopes: ['user:inference'] }, ...extra });
const faults = (f) => { process.env.FAKE_SEC_FAULTS = JSON.stringify(f); };
const argvLog = () => (fs.existsSync(process.env.FAKE_SEC_LOG) ? fs.readFileSync(process.env.FAKE_SEC_LOG, 'utf8') : '');

function makeProfile(name, { email, endpoint = false, extra = {} } = {}) {
  const dir = dirOf(name);
  fs.mkdirSync(dir, { recursive: true });
  const data = { numStartups: 3, ...extra };
  if (email) {
    data.oauthAccount = { emailAddress: email, accountUuid: `u-${name}`, organizationUuid: `o-${name}` };
    data.orgModelDefaultCache = { org: name };
    data.modelAccessCache = { org: name };
  }
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify(data, null, 2), { mode: 0o600 });
  if (endpoint) fs.writeFileSync(path.join(dir, '.cc-env.json'), JSON.stringify({ base_url: 'https://x.example', token: 't' }));
  return dir;
}

function setup({ bLogin = false } = {}) {
  makeProfile('a', { email: 'alice@example.com' });
  makeProfile('b', bLogin ? { email: 'bob@example.com' } : {});
  const data = { [svc('a')]: { account: 'me', secret: loginJson(TOKEN_A) } };
  if (bLogin) data[svc('b')] = { account: 'me', secret: loginJson(TOKEN_B, { mcpOAuth: { srv: 'b-mcp' } }) };
  putItems(data);
}

const mac = { platform: 'darwin', live: none };

describe.skipIf(isWin)('keychain.js', () => {
  it('writes over stdin only, hex-encoded, and reads back', async () => {
    await keychain.write('Claude Code-credentials-0000abcd', 'me', loginJson(TOKEN_A));
    expect(items()['Claude Code-credentials-0000abcd'].secret).toBe(loginJson(TOKEN_A));
    expect(await keychain.readSecret('Claude Code-credentials-0000abcd', 'me')).toBe(loginJson(TOKEN_A));
    const log = argvLog();
    expect(log).toContain('["-i"]');
    expect(log).not.toContain(TOKEN_A);
    expect(log).not.toContain(Buffer.from(TOKEN_A).toString('hex'));
    for (const l of log.trim().split('\n')) expect(JSON.parse(l).at(-1) === process.env.CCHOST_KEYCHAIN || l === '["-i"]').toBe(true);
  });

  it('refuses a line over 4000 bytes instead of using argv', async () => {
    const big = JSON.stringify({ claudeAiOauth: { refreshToken: 'x'.repeat(2100) } });
    await expect(keychain.write('Claude Code-credentials-0000abcd', 'me', big)).rejects.toThrow(/too large/);
    expect(items()).toEqual({});
    expect(argvLog()).toBe('');
  });

  it('a write security silently drops is a failure', async () => {
    faults({ keep: ['Claude Code-credentials-0000abcd'] });
    await expect(keychain.write('Claude Code-credentials-0000abcd', 'me', '{}')).rejects.toThrow(/did not keep/);
  });

  it('finds attributes without the secret and spots overflow items', async () => {
    putItems({ 'Claude Code-credentials-0000abcd': { account: 'me', secret: '{}' }, 'Claude Code-credentials-0000abcd-overflow-1': { account: 'me', secret: 'x' } });
    expect(await keychain.find('Claude Code-credentials-0000abcd')).toEqual({ exists: true, account: 'me' });
    expect(await keychain.find('Claude Code-credentials-ffffffff')).toEqual({ exists: false, account: null });
    expect(await keychain.hasOverflow('Claude Code-credentials-0000abcd')).toBe(true);
    expect(argvLog()).not.toMatch(/"-w"/);
  });

  it('decodes a secret security printed as hex', async () => {
    putItems({ 'Claude Code-credentials-0000abcd': { account: 'me', secret: Buffer.from('{"k":"é"}').toString('hex') } });
    expect(await keychain.readSecret('Claude Code-credentials-0000abcd')).toBe('{"k":"é"}');
  });

  it('runs /usr/bin/security, never one found on PATH; an override must be absolute', () => {
    delete process.env.CCHOST_SECURITY_BIN;
    expect(keychain.securityBin()).toBe('/usr/bin/security');
    process.env.CCHOST_SECURITY_BIN = 'security';
    expect(() => keychain.securityBin()).toThrow(/absolute/);
  });

  it('refuses odd characters in a service or account', async () => {
    await expect(keychain.find('Claude"; rm')).rejects.toThrow(/unexpected characters/);
    await expect(keychain.write('Claude Code-credentials-0000abcd', 'a"b', '{}')).rejects.toThrow(/unexpected characters/);
  });
});

describe.skipIf(isWin)('login move (Keychain)', () => {
  it('previews from attributes only, with masked emails', async () => {
    setup();
    const lines = await login.preview('move', ['a', 'b'], mac);
    const text = JSON.stringify(lines);
    expect(text).toMatch(/a\*+\.com/);
    expect(text).not.toContain('alice@');
    expect(lines.some((l) => l.kind === 'error')).toBe(false);
    expect(argvLog()).not.toMatch(/"-w"/);
    expect(items()[svc('a')]).toBeTruthy();
  });

  it('copies, verifies, then deletes; moves the account and clears caches', async () => {
    setup();
    fs.writeFileSync(path.join(dirOf('a'), 'policy-limits.json'), '{"org":"a"}');
    const lines = await login.apply('move', ['a', 'b'], mac);
    const kc = items();
    expect(kc[svc('a')]).toBeUndefined();
    expect(JSON.parse(kc[svc('b')].secret).claudeAiOauth.refreshToken).toBe(TOKEN_A);
    expect(kc[svc('b')].account).toBe('me');
    expect(claudeJson('b').oauthAccount.emailAddress).toBe('alice@example.com');
    expect(claudeJson('b').orgModelDefaultCache).toBeUndefined();
    expect(claudeJson('a').oauthAccount).toBeUndefined();
    expect(claudeJson('a').modelAccessCache).toBeUndefined();
    expect(claudeJson('a').numStartups).toBe(3);
    expect(fs.existsSync(path.join(dirOf('a'), 'policy-limits.json'))).toBe(false);
    expect(fs.readFileSync(path.join(dirOf('b'), 'policy-limits.json'), 'utf8')).toBe('{"org":"a"}');
    const text = JSON.stringify(lines);
    expect(text).not.toContain(TOKEN_A);
    expect(text).not.toContain('alice@');
    expect(argvLog()).not.toContain(TOKEN_A);

    const id = /cchost restore (\S+)/.exec(text)[1];
    const b = backup.list().find((x) => x.id === id);
    expect(b.secret).toBe(true);
    expect(b.entries.filter((e) => e.kind === 'keychain')).toHaveLength(2);
    for (const n of fs.readdirSync(path.join(backup.root(), id))) {
      expect(fs.statSync(path.join(backup.root(), id, n)).mode & 0o777).toBe(0o600);
    }
  });

  it('keeps other keys of the item (MCP logins) with their profile', async () => {
    setup();
    putItems({ [svc('a')]: { account: 'me', secret: loginJson(TOKEN_A, { mcpOAuth: { srv: 'a-mcp' } }) } });
    await login.apply('move', ['a', 'b'], mac);
    expect(JSON.parse(items()[svc('a')].secret)).toEqual({ mcpOAuth: { srv: 'a-mcp' } });
    expect(JSON.parse(items()[svc('b')].secret).mcpOAuth).toBeUndefined();
  });

  it('refuses a destination with a login unless --force, which backs it up', async () => {
    setup({ bLogin: true });
    await expect(login.apply('move', ['a', 'b'], mac)).rejects.toThrow(/already has a stored login.*--force/s);
    const lines = await login.apply('move', ['a', 'b'], { ...mac, force: true });
    const kc = items();
    expect(JSON.parse(kc[svc('b')].secret)).toEqual({ ...JSON.parse(loginJson(TOKEN_A)), mcpOAuth: { srv: 'b-mcp' } });
    const id = /cchost restore (\S+)/.exec(JSON.stringify(lines))[1];
    const stored = fs.readdirSync(path.join(backup.root(), id)).filter((n) => n.endsWith('keychain'))
      .map((n) => fs.readFileSync(path.join(backup.root(), id, n), 'utf8'));
    expect(stored.some((s) => s.includes(TOKEN_B))).toBe(true);
  });

  it('refuses endpoint profiles, the same profile, a missing login and missing profiles', async () => {
    setup();
    makeProfile('ep', { endpoint: true });
    await expect(login.preview('move', ['a', 'ep'], mac)).rejects.toThrow(/custom endpoint/);
    await expect(login.apply('move', ['ep', 'a'], mac)).rejects.toThrow(/custom endpoint/);
    await expect(login.apply('move', ['a', 'a'], mac)).rejects.toThrow(/same account/);
    await expect(login.apply('move', ['b', 'a'], { ...mac, force: true })).rejects.toThrow(/"b" has no stored login/);
    await expect(login.apply('move', ['a', 'nope'], mac)).rejects.toThrow(/does not exist/);
    expect(items()[svc('a')]).toBeTruthy();
  });

  it('refuses when the login is split over overflow items', async () => {
    setup();
    putItems({ ...items(), [`${svc('a')}-overflow-1`]: { account: 'me', secret: 'rest' } });
    await expect(login.apply('move', ['a', 'b'], mac)).rejects.toThrow(/several Keychain items/);
    expect(items()[svc('b')]).toBeUndefined();
  });

  it('refuses while Claude runs on either profile, listing the pids', async () => {
    setup();
    const live = async (dir) => (dir === dirOf('b') ? [{ pid: 4242 }] : []);
    await expect(login.apply('move', ['a', 'b'], { platform: 'darwin', live })).rejects.toThrow(/running on "b" \(pid 4242\)/);
    const lines = await login.preview('move', ['a', 'b'], { platform: 'darwin', live });
    expect(lines.find((l) => l.kind === 'error').text).toMatch(/4242/);
    expect(items()[svc('b')]).toBeUndefined();
  });

  it('rolls back when Claude refreshed the source in between', async () => {
    setup();
    const beforeA = fs.readFileSync(path.join(dirOf('a'), '.claude.json'), 'utf8');
    faults({ refresh: { after: svc('b'), change: svc('a') } });
    await expect(login.apply('move', ['a', 'b'], mac)).rejects.toThrow(/changed while cchost was working.*Nothing was changed/s);
    const kc = items();
    expect(kc[svc('b')]).toBeUndefined();
    expect(kc[svc('a')].secret).toBe(`${loginJson(TOKEN_A)}-refreshed`);
    expect(fs.readFileSync(path.join(dirOf('a'), '.claude.json'), 'utf8')).toBe(beforeA);
    expect(claudeJson('b').oauthAccount).toBeUndefined();
  });

  it('a failed copy changes nothing', async () => {
    setup();
    faults({ failWrite: [svc('b')] });
    await expect(login.apply('move', ['a', 'b'], mac)).rejects.toThrow(/refused the write.*Nothing was changed/s);
    expect(items()[svc('a')].secret).toBe(loginJson(TOKEN_A));
    expect(items()[svc('b')]).toBeUndefined();
    expect(claudeJson('a').oauthAccount.emailAddress).toBe('alice@example.com');
  });

  it('a failed delete puts the copy back; the login stays in the source', async () => {
    setup({ bLogin: true });
    faults({ failDelete: [svc('a')] });
    // b had only its own; a move with --force must leave both as they were.
    await expect(login.apply('move', ['a', 'b'], { ...mac, force: true })).rejects.toThrow(/Nothing was changed/);
    expect(items()[svc('a')].secret).toBe(loginJson(TOKEN_A));
    expect(items()[svc('b')].secret).toBe(loginJson(TOKEN_B, { mcpOAuth: { srv: 'b-mcp' } }));
    expect(claudeJson('b').oauthAccount.emailAddress).toBe('bob@example.com');
  });

  it('keeps the copy when the source cannot be put back after a failed delete', async () => {
    setup();
    faults({ deleteThenFail: [svc('a')], failWrite: [svc('a')] });
    await expect(login.apply('move', ['a', 'b'], mac)).rejects.toThrow(/Undoing it failed too/);
    expect(items()[svc('b')].secret).toBe(loginJson(TOKEN_A));
  });

  it('cchost restore puts both logins and both .claude.json back', async () => {
    setup();
    const lines = await login.apply('move', ['a', 'b'], mac);
    const id = /cchost restore (\S+)/.exec(JSON.stringify(lines))[1];
    const preview = await actions.ACTIONS.restore({ id }, { dryRun: true });
    expect(JSON.stringify(preview)).not.toContain(TOKEN_A);
    expect(preview.filter((l) => /stored login/.test(l.text))).toHaveLength(2);
    const out = await actions.ACTIONS.restore({ id }, { dryRun: false, terminal: true });
    expect(out.some((l) => /out of date/.test(l.text))).toBe(true);
    const kc = items();
    expect(kc[svc('a')].secret).toBe(loginJson(TOKEN_A));
    expect(kc[svc('b')]).toBeUndefined();
    expect(claudeJson('a').oauthAccount.emailAddress).toBe('alice@example.com');
    expect(claudeJson('b').oauthAccount).toBeUndefined();
    expect(argvLog()).not.toContain(TOKEN_A);
  });

  it('moving a login back is not refused by the MCP-only item a move leaves behind', async () => {
    setup();
    putItems({ [svc('a')]: { account: 'me', secret: loginJson(TOKEN_A, { mcpOAuth: {} }) } });
    await login.apply('move', ['a', 'b'], mac);
    expect(JSON.parse(items()[svc('a')].secret)).toEqual({ mcpOAuth: {} });
    const pre = await login.preview('move', ['b', 'a'], mac);
    expect(pre.filter((l) => l.kind === 'error')).toEqual([]);
    expect(JSON.stringify(pre)).not.toMatch(/loses its current login/);
    await login.apply('move', ['b', 'a'], mac);
    expect(JSON.parse(items()[svc('a')].secret)).toEqual({ ...JSON.parse(loginJson(TOKEN_A)), mcpOAuth: {} });
    expect(items()[svc('b')]).toBeUndefined();
    expect(claudeJson('a').oauthAccount.emailAddress).toBe('alice@example.com');
  });

  it('a destination whose item does hold a login is still refused at apply without --force', async () => {
    setup();
    // .claude.json says logged out, but the item has a login: the item wins.
    putItems({ ...items(), [svc('b')]: { account: 'me', secret: loginJson(TOKEN_B) } });
    await expect(login.apply('move', ['a', 'b'], mac)).rejects.toThrow(/"b" already has a stored login/);
    expect(items()[svc('b')].secret).toBe(loginJson(TOKEN_B));
  });

  it('restore removes the policy files the move created', async () => {
    setup();
    fs.writeFileSync(path.join(dirOf('a'), 'remote-settings.json'), '{"org":"a"}');
    fs.writeFileSync(path.join(dirOf('a'), 'policy-limits.json'), '{"org":"a"}');
    const lines = await login.apply('move', ['a', 'b'], mac);
    expect(fs.existsSync(path.join(dirOf('b'), 'remote-settings.json'))).toBe(true);
    const id = /cchost restore (\S+)/.exec(JSON.stringify(lines))[1];
    await backup.restore(id);
    expect(fs.readdirSync(dirOf('b')).filter((n) => login.POLICY_RE.test(n))).toEqual([]);
    expect(fs.readFileSync(path.join(dirOf('a'), 'remote-settings.json'), 'utf8')).toBe('{"org":"a"}');
  });

  it('a restore whose second Keychain write fails puts the first back', async () => {
    setup({ bLogin: true });
    const lines = await login.apply('swap', ['a', 'b'], mac);
    const id = /cchost restore (\S+)/.exec(JSON.stringify(lines))[1];
    const swapped = items();
    const jsonA = fs.readFileSync(path.join(dirOf('a'), '.claude.json'), 'utf8');
    faults({ failWrite: [svc('b')] });
    await expect(backup.restore(id)).rejects.toThrow(/refused the write.*Nothing was changed/s);
    expect(items()[svc('a')].secret).toBe(swapped[svc('a')].secret);
    expect(items()[svc('b')].secret).toBe(swapped[svc('b')].secret);
    expect(fs.readFileSync(path.join(dirOf('a'), '.claude.json'), 'utf8')).toBe(jsonA);
  });

  it('a restore checks every login fits before writing any', async () => {
    setup({ bLogin: true });
    const lines = await login.apply('swap', ['a', 'b'], mac);
    const id = /cchost restore (\S+)/.exec(JSON.stringify(lines))[1];
    const dir = path.join(backup.root(), id);
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const eb = m.entries.find((e) => e.service === svc('b'));
    fs.writeFileSync(path.join(dir, eb.stored), JSON.stringify({ claudeAiOauth: { refreshToken: 'x'.repeat(2100) } }));
    const swapped = items();
    await expect(backup.restore(id)).rejects.toThrow(/too large/);
    expect(items()).toEqual(swapped);
    expect(argvLog()).not.toMatch(/x{100}/);
  });

  it('a restore checks the current logins it saves for undo fit too', async () => {
    setup({ bLogin: true });
    const lines = await login.apply('swap', ['a', 'b'], mac);
    const id = /cchost restore (\S+)/.exec(JSON.stringify(lines))[1];
    putItems({ ...items(), [svc('a')]: { account: 'me', secret: JSON.stringify({ claudeAiOauth: { refreshToken: 'y'.repeat(2100) } }) } });
    const now = items();
    const count = backup.list().length;
    await expect(backup.restore(id)).rejects.toThrow(/too large/);
    expect(items()).toEqual(now);
    expect(backup.list().length).toBe(count);
  });

  it('a restore that cannot be undone names the backup that holds the state before it', async () => {
    setup();
    const lines = await login.apply('move', ['a', 'b'], mac);
    const id = /cchost restore (\S+)/.exec(JSON.stringify(lines))[1];
    faults({ failDelete: [svc('a'), svc('b')] });
    let err;
    try { await backup.restore(id); } catch (e) { err = e; }
    expect(err.message).toMatch(/Undoing it failed too/);
    const undoId = /cchost restore (\S+)/.exec(err.message)[1];
    expect(undoId).not.toBe(id);
    expect(backup.list().some((b) => b.id === undoId)).toBe(true);
  });

  it('restore refuses while Claude runs on the profile', async () => {
    setup();
    const lines = await login.apply('move', ['a', 'b'], mac);
    const id = /cchost restore (\S+)/.exec(JSON.stringify(lines))[1];
    await expect(backup.restore(id, { live: async () => [{ pid: 77 }] })).rejects.toThrow(/pid 77/);
    expect(items()[svc('b')]).toBeTruthy();
  });
});

describe.skipIf(isWin)('login swap (Keychain)', () => {
  it('swaps both logins and account details through a temporary copy', async () => {
    setup({ bLogin: true });
    const lines = await login.apply('swap', ['a', 'b'], mac);
    const kc = items();
    expect(JSON.parse(kc[svc('a')].secret)).toEqual({ ...JSON.parse(loginJson(TOKEN_B)) });
    expect(JSON.parse(kc[svc('b')].secret)).toEqual({ ...JSON.parse(loginJson(TOKEN_A)), mcpOAuth: { srv: 'b-mcp' } });
    expect(Object.keys(kc).filter((k) => k.startsWith('cchost-swap'))).toEqual([]);
    expect(claudeJson('a').oauthAccount.emailAddress).toBe('bob@example.com');
    expect(claudeJson('b').oauthAccount.emailAddress).toBe('alice@example.com');
    expect(JSON.stringify(lines)).not.toMatch(/alice@|bob@|secret/);
  });

  it('a failure half-way rolls both back to the snapshot', async () => {
    setup({ bLogin: true });
    faults({ failWrite: [svc('b')] });
    await expect(login.apply('swap', ['a', 'b'], mac)).rejects.toThrow(/Nothing was changed/);
    const kc = items();
    expect(kc[svc('a')].secret).toBe(loginJson(TOKEN_A));
    expect(kc[svc('b')].secret).toBe(loginJson(TOKEN_B, { mcpOAuth: { srv: 'b-mcp' } }));
    expect(Object.keys(kc).filter((k) => k.startsWith('cchost-swap'))).toEqual([]);
    expect(claudeJson('a').oauthAccount.emailAddress).toBe('alice@example.com');
  });

  it('rolls back when the second login was refreshed in between', async () => {
    setup({ bLogin: true });
    faults({ refresh: { after: svc('a'), change: svc('b') } });
    await expect(login.apply('swap', ['a', 'b'], mac)).rejects.toThrow(/"b" changed/);
    const kc = items();
    expect(kc[svc('a')].secret).toBe(loginJson(TOKEN_A));
    expect(kc[svc('b')].secret).toMatch(/-refreshed$/);
  });

  it('the preview refuses a side whose item holds no login, as runSwap would', async () => {
    setup();
    putItems({ ...items(), [svc('b')]: { account: 'me', secret: JSON.stringify({ mcpOAuth: {} }) } });
    const pre = await login.preview('swap', ['a', 'b'], mac);
    expect(pre.find((l) => l.kind === 'error').text).toMatch(/"b" has no stored login; use: cchost login move a b/);
  });

  it('needs a login on both sides', async () => {
    setup();
    await expect(login.apply('swap', ['a', 'b'], mac)).rejects.toThrow(/"b" has no stored login; use: cchost login move a b/);
  });
});

describe.skipIf(isWin)('login move (.credentials.json, Linux and Windows)', () => {
  const lin = { platform: 'linux', live: none };
  const cred = (n) => path.join(dirOf(n), '.credentials.json');

  it('moves the file 0600 and swaps back', async () => {
    makeProfile('a', { email: 'alice@example.com' });
    makeProfile('b');
    fs.writeFileSync(cred('a'), loginJson(TOKEN_A), { mode: 0o600 });
    await login.apply('move', ['a', 'b'], lin);
    expect(fs.existsSync(cred('a'))).toBe(false);
    expect(fs.readFileSync(cred('b'), 'utf8')).toBe(loginJson(TOKEN_A));
    expect(fs.statSync(cred('b')).mode & 0o777).toBe(0o600);
    fs.writeFileSync(cred('a'), loginJson(TOKEN_B), { mode: 0o600 });
    await login.apply('swap', ['a', 'b'], lin);
    expect(JSON.parse(fs.readFileSync(cred('a'), 'utf8')).claudeAiOauth.refreshToken).toBe(TOKEN_A);
    expect(JSON.parse(fs.readFileSync(cred('b'), 'utf8')).claudeAiOauth.refreshToken).toBe(TOKEN_B);
    expect(fs.existsSync(path.join(dirOf('a'), '.credentials.cchost-swap.json'))).toBe(false);
    expect(argvLog()).toBe('');
  });

  it('secures every .credentials.json it writes (an ACL on Windows)', async () => {
    makeProfile('a', { email: 'alice@example.com' });
    makeProfile('b');
    fs.writeFileSync(cred('a'), loginJson(TOKEN_A), { mode: 0o600 });
    const spy = vi.spyOn(createRequire(import.meta.url)('../lib/env.js'), 'secureFile');
    try {
      await login.apply('move', ['a', 'b'], lin);
      expect(spy).toHaveBeenCalledWith(cred('b'));
    } finally {
      spy.mockRestore();
    }
  });

  it('restore secures the .credentials.json it puts back', async () => {
    makeProfile('a', { email: 'alice@example.com' });
    makeProfile('b');
    fs.writeFileSync(cred('a'), loginJson(TOKEN_A), { mode: 0o600 });
    const lines = await login.apply('move', ['a', 'b'], lin);
    const id = /cchost restore (\S+)/.exec(JSON.stringify(lines))[1];
    const spy = vi.spyOn(createRequire(import.meta.url)('../lib/env.js'), 'secureFile');
    try {
      await backup.restore(id);
      expect(spy).toHaveBeenCalledWith(cred('a'));
    } finally {
      spy.mockRestore();
    }
  });

  it('restore refuses while Claude runs on a profile whose .credentials.json it would change', async () => {
    makeProfile('a', { email: 'alice@example.com' });
    makeProfile('b');
    fs.writeFileSync(cred('a'), loginJson(TOKEN_A), { mode: 0o600 });
    const lines = await login.apply('move', ['a', 'b'], lin);
    const id = /cchost restore (\S+)/.exec(JSON.stringify(lines))[1];
    const live = async (dir) => (dir === dirOf('b') ? [{ pid: 77 }] : []);
    await expect(backup.restore(id, { live })).rejects.toThrow(/pid 77/);
    expect(fs.readFileSync(cred('b'), 'utf8')).toBe(loginJson(TOKEN_A));
  });

  it('a move back over the MCP-only file a move leaves behind needs no --force', async () => {
    makeProfile('a', { email: 'alice@example.com' });
    makeProfile('b');
    fs.writeFileSync(cred('a'), loginJson(TOKEN_A, { mcpOAuth: {} }), { mode: 0o600 });
    await login.apply('move', ['a', 'b'], lin);
    expect(JSON.parse(fs.readFileSync(cred('a'), 'utf8'))).toEqual({ mcpOAuth: {} });
    await login.apply('move', ['b', 'a'], lin);
    expect(JSON.parse(fs.readFileSync(cred('a'), 'utf8')).claudeAiOauth.refreshToken).toBe(TOKEN_A);
  });

  it('macOS refuses a profile that has both a Keychain login and .credentials.json', async () => {
    setup();
    fs.writeFileSync(cred('b'), '{}');
    await expect(login.apply('move', ['a', 'b'], mac)).rejects.toThrow(/credentials.json/);
  });
});

describe.skipIf(process.platform !== 'darwin')('CLI and web view', () => {
  async function capture(...argv) {
    const write = process.stdout.write;
    let out = '';
    process.stdout.write = (t) => { out += t; return true; };
    let code;
    try {
      code = await cli.run(argv);
    } finally {
      process.stdout.write = write;
    }
    return { code, out };
  }

  it('--dry-run --json prints one JSON document and changes nothing', async () => {
    setup();
    const { code, out } = await capture('login', 'move', 'a', 'b', '--dry-run', '--json');
    expect(code).toBe(0);
    const doc = JSON.parse(out);
    expect(doc.dryRun).toBe(true);
    expect(doc.lines.some((l) => /a\*+\.com/.test(l.text))).toBe(true);
    expect(items()[svc('a')]).toBeTruthy();
  });

  it('asks for confirmation: without a terminal it needs --yes', async () => {
    setup();
    const res = await capture('login', 'move', 'a', 'b', '--json');
    expect(res.code).toBe(2);
    expect(JSON.parse(res.out).error).toMatch(/--yes/);
    expect(items()[svc('b')]).toBeUndefined();
    const ok = await capture('login', 'move', 'a', 'b', '--yes', '--json');
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out).ok).toBe(true);
    expect(items()[svc('b')]).toBeTruthy();
  });

  it('rejects unknown flags and subcommands', async () => {
    await expect(cli.run(['login', 'swap', 'a', 'b', '--force'])).rejects.toThrow(/Unknown flag: --force/);
    await expect(cli.run(['login', 'copy', 'a', 'b'])).rejects.toThrow(/Unknown login command/);
  });

  it('the web view previews a restore that holds logins but never applies it; the CLI asks first', async () => {
    setup();
    const lines = await login.apply('move', ['a', 'b'], mac);
    const id = /cchost restore (\S+)/.exec(JSON.stringify(lines))[1];
    const pre = await actions.ACTIONS.restore({ id }, { dryRun: true });
    expect(pre.some((l) => /stored login/.test(l.text))).toBe(true);
    await expect(actions.ACTIONS.restore({ id }, { dryRun: false })).rejects.toThrow(/terminal: cchost restore/);
    expect(items()[svc('b')]).toBeTruthy();
    const res = await capture('restore', id, '--json');
    expect(res.code).toBe(2);
    expect(JSON.parse(res.out).error).toMatch(/--yes/);
    expect(items()[svc('b')]).toBeTruthy();
    const ok = await capture('restore', id, '--yes', '--json');
    expect(ok.code).toBe(0);
    expect(items()[svc('b')]).toBeUndefined();
    expect(items()[svc('a')].secret).toBe(loginJson(TOKEN_A));
  });

  it('the web view can preview but never apply', async () => {
    setup();
    const lines = await actions.ACTIONS['login-move']({ from: 'a', to: 'b' }, { dryRun: true });
    expect(lines.some((l) => /cchost login move a b/.test(l.text))).toBe(true);
    await expect(actions.ACTIONS['login-move']({ from: 'a', to: 'b' }, { dryRun: false })).rejects.toThrow(/terminal/);
    await expect(actions.ACTIONS['login-swap']({ from: 'a', to: 'b' }, { dryRun: false })).rejects.toThrow(/terminal/);
    expect(items()[svc('b')]).toBeUndefined();
  });
});
