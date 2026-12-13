import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import backup from '../lib/backup.js';
import cli from '../lib/cli/index.js';

const SECRET = 'SENTINEL-backup-secret-6a5b4c3d2e1f';
const posix = process.platform !== 'win32';

let home;
let realHomedir;
const prof = (...p) => path.join(home, '.claude-profiles', ...p);
const manifestOf = (id) => JSON.parse(fs.readFileSync(path.join(backup.root(), id, 'manifest.json'), 'utf8'));
const writeManifest = (id, m) => fs.writeFileSync(path.join(backup.root(), id, 'manifest.json'), JSON.stringify(m));

function snapshot(file, op = 't') {
  const tx = backup.begin(op);
  tx.touch(file);
  return tx.done();
}

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-backup-')));
  realHomedir = os.homedir;
  os.homedir = () => home;
  fs.mkdirSync(prof('work'), { recursive: true });
});

afterEach(() => {
  os.homedir = realHomedir;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('backup v2 manifest', () => {
  it('writes version 2 with a kind on every entry and keeps the file mode', async () => {
    const f = prof('work', 'settings.json');
    fs.writeFileSync(f, '{"a":1}', { mode: 0o640 });
    if (posix) fs.chmodSync(f, 0o640);
    const id = snapshot(f);
    const m = manifestOf(id);
    expect(m.version).toBe(2);
    expect(m.entries).toHaveLength(1);
    expect(m.entries[0]).toMatchObject({ kind: 'file', path: f, existed: true });
    if (posix) expect(m.entries[0].mode).toBe(0o640);
  });

  it('lists v1 manifests as file entries', async () => {
    const f = prof('work', '.claude.json');
    fs.writeFileSync(f, '{"v":1}');
    const id = '20250101-010101-000-old';
    const dir = path.join(backup.root(), id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '0-.claude.json'), '{"v":0}');
    writeManifest(id, { id, op: 'old', createdAt: '2025-01-01T01:01:01.000Z', files: [{ path: f, stored: '0-.claude.json', existed: true }] });
    const b = backup.list().find((x) => x.id === id);
    expect(b.files).toEqual([f]);
    expect(b.entries).toEqual([{ kind: 'file', path: f, label: null }]);
    await backup.restore(id);
    expect(fs.readFileSync(f, 'utf8')).toBe('{"v":0}');
  });

  it('makes the backup root 0700, fixing an existing one', async () => {
    if (!posix) return;
    fs.mkdirSync(backup.root(), { mode: 0o755 });
    fs.chmodSync(backup.root(), 0o755);
    const f = prof('work', 'a.json');
    fs.writeFileSync(f, '{}');
    snapshot(f);
    expect(fs.statSync(backup.root()).mode & 0o777).toBe(0o700);
    fs.chmodSync(backup.root(), 0o755);
    backup.list();
    expect(fs.statSync(backup.root()).mode & 0o777).toBe(0o700);
  });

  it('gives two backups in the same millisecond different ids', async () => {
    const f = prof('work', 'a.json');
    fs.writeFileSync(f, '{}');
    const ids = new Set();
    for (let i = 0; i < 20; i++) ids.add(snapshot(f, 'same'));
    expect(ids.size).toBe(20);
    expect(backup.list()).toHaveLength(20);
  });
});

describe('path-less kinds', () => {
  function keychainBackup() {
    const tx = backup.begin('login-move');
    tx.keychain({ service: `Claude Code-credentials-${SECRET}`, account: `acct-${SECRET}`, secret: SECRET });
    return tx.done();
  }

  it('stores a keychain entry 0600 and never lists its service, account or secret', async () => {
    const id = keychainBackup();
    const b = backup.list().find((x) => x.id === id);
    expect(b.files).toEqual([]);
    expect(b.entries).toEqual([{ kind: 'keychain', path: null, label: 'Keychain login' }]);
    expect(b.secret).toBe(true);
    expect(JSON.stringify(backup.list())).not.toContain(SECRET);
    if (posix) {
      for (const n of fs.readdirSync(path.join(backup.root(), id))) {
        expect(fs.statSync(path.join(backup.root(), id, n)).mode & 0o777).toBe(0o600);
      }
    }
  });

  it('cchost backups and restore print path-less entries without Keychain details', async () => {
    const id = keychainBackup();
    const realWrite = process.stdout.write;
    let out = '';
    let text = '';
    process.stdout.write = (t) => { out += t; return true; };
    try {
      await cli.run(['backups']);
      text = out;
      await cli.run(['backups', '--json']);
      await cli.run(['restore', id, '--json']);
    } finally {
      process.stdout.write = realWrite;
    }
    expect(text).toContain('Keychain login');
    expect(out).toContain('"kind": "keychain"');
    expect(out).toContain('"ok":false');
    expect(out).not.toContain(SECRET);
  });

  it('refuses a Keychain entry it does not understand, without naming it', async () => {
    const id = keychainBackup();
    let err;
    try { await backup.restore(id, { dryRun: true }); } catch (e) { err = e; }
    expect(err.message).toMatch(/Keychain/);
    expect(err.message).not.toContain(SECRET);
    await expect(backup.restore(id)).rejects.toThrow(/Keychain/);
  });

  it('refuses unknown kinds', async () => {
    const f = prof('work', 'a.json');
    fs.writeFileSync(f, '{}');
    const id = snapshot(f);
    const m = manifestOf(id);
    m.entries.push({ kind: 'mystery', path: f });
    writeManifest(id, m);
    await expect(backup.restore(id, { dryRun: true })).rejects.toThrow(/unknown kind "mystery"/);
    await expect(backup.restore(id)).rejects.toThrow(/unknown kind/);
  });

  it('backs up and restores a repo-local settings file', async () => {
    const repo = path.join(home, 'src', 'api');
    const f = path.join(repo, '.claude', 'settings.local.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '{"before":true}');
    const tx = backup.begin('repo');
    tx.touch(f, { kind: 'repo-local' });
    const id = tx.done();
    expect(backup.list()[0].entries).toEqual([{ kind: 'repo-local', path: f, label: null }]);
    fs.writeFileSync(f, '{"after":true}');
    await backup.restore(id);
    expect(fs.readFileSync(f, 'utf8')).toBe('{"before":true}');
  });

  it('refuses a repo-local path that is not .claude/settings.local.json or goes through a link', async () => {
    const repo = path.join(home, 'src', 'api');
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    expect(() => backup.begin('x').touch(path.join(repo, '.claude', 'settings.json'), { kind: 'repo-local' })).toThrow(/settings\.local\.json/);
    const elsewhere = path.join(home, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'settings.local.json'), '{}');
    const linked = path.join(home, 'src', 'web');
    fs.mkdirSync(linked, { recursive: true });
    try { fs.symlinkSync(elsewhere, path.join(linked, '.claude')); } catch { return; }
    const tx = backup.begin('x');
    expect(() => tx.touch(path.join(linked, '.claude', 'settings.local.json'), { kind: 'repo-local' })).toThrow(/link/);
    expect(tx.done()).toBe(null);
  });
});

describe('restore safety', () => {
  it('puts back the original file mode, never readable by others', async () => {
    if (!posix) return;
    const f = prof('work', 'settings.json');
    fs.writeFileSync(f, '{"a":1}');
    fs.chmodSync(f, 0o644);
    const id = snapshot(f);
    fs.writeFileSync(f, '{"a":2}');
    fs.chmodSync(f, 0o600);
    await backup.restore(id);
    expect(fs.readFileSync(f, 'utf8')).toBe('{"a":1}');
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
  });

  it('keeps a tighter original mode', async () => {
    if (!posix) return;
    const f = prof('work', 'settings.json');
    fs.writeFileSync(f, '{"a":1}');
    fs.chmodSync(f, 0o400);
    const id = snapshot(f);
    fs.chmodSync(f, 0o600);
    fs.writeFileSync(f, '{"a":2}');
    await backup.restore(id);
    expect(fs.statSync(f).mode & 0o777).toBe(0o400);
  });

  it('refuses a manifest from a newer cchost', async () => {
    const f = prof('work', '.claude.json');
    fs.writeFileSync(f, '{"a":1}');
    const id = snapshot(f);
    writeManifest(id, { ...manifestOf(id), version: 3 });
    fs.writeFileSync(f, '{"a":2}');
    await expect(backup.restore(id, { dryRun: true })).rejects.toThrow(/newer cchost/);
    await expect(backup.restore(id)).rejects.toThrow(/newer cchost/);
    expect(fs.readFileSync(f, 'utf8')).toBe('{"a":2}');
  });

  it('refuses when the profile folder is gone', async () => {
    const f = prof('work', '.claude.json');
    fs.writeFileSync(f, '{}');
    const id = snapshot(f);
    fs.rmSync(prof('work'), { recursive: true, force: true });
    await expect(backup.restore(id, { dryRun: true })).rejects.toThrow(/no longer exists/);
    await expect(backup.restore(id)).rejects.toThrow(/no longer exists/);
    expect(fs.existsSync(prof('work'))).toBe(false);
  });

  it('refuses a path that became a link, before saving or writing anything', async () => {
    const f = prof('work', 'settings.json');
    fs.writeFileSync(f, '{"mine":1}');
    const id = snapshot(f);
    const target = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '{"pool":1}');
    fs.rmSync(f);
    try { fs.symlinkSync(target, f); } catch { return; }
    const before = backup.list().length;
    await expect(backup.restore(id)).rejects.toThrow(/link/);
    expect(fs.readFileSync(target, 'utf8')).toBe('{"pool":1}');
    expect(fs.lstatSync(f).isSymbolicLink()).toBe(true);
    expect(backup.list().length).toBe(before);
  });

  it('checks every entry before changing any', async () => {
    const a = prof('work', 'a.json');
    fs.mkdirSync(prof('gone'));
    const b = prof('gone', 'b.json');
    fs.writeFileSync(a, '{"a":0}');
    fs.writeFileSync(b, '{"b":0}');
    const tx = backup.begin('two');
    tx.touch(a);
    tx.touch(b);
    const id = tx.done();
    fs.writeFileSync(a, '{"a":1}');
    fs.rmSync(prof('gone'), { recursive: true });
    await expect(backup.restore(id)).rejects.toThrow(/no longer exists/);
    expect(fs.readFileSync(a, 'utf8')).toBe('{"a":1}');
  });
});

describe('pruning', () => {
  it('drops backups holding a secret after 7 days, keeps others', async () => {
    const f = prof('work', '.credentials.json');
    fs.writeFileSync(f, JSON.stringify({ token: SECRET }));
    const tx = backup.begin('creds');
    tx.touch(f, { secret: true });
    const secretId = tx.done();
    const plainFile = prof('work', 'a.json');
    fs.writeFileSync(plainFile, '{}');
    const plainId = snapshot(plainFile);
    expect(backup.list().find((b) => b.id === secretId).secret).toBe(true);

    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    for (const id of [secretId, plainId]) writeManifest(id, { ...manifestOf(id), createdAt: old });
    const ids = backup.list().map((b) => b.id);
    expect(ids).toContain(plainId);
    expect(ids).not.toContain(secretId);
    expect(fs.existsSync(path.join(backup.root(), secretId))).toBe(false);
  });

  it('a restore of a secret backup is itself marked secret', async () => {
    const f = prof('work', '.credentials.json');
    fs.writeFileSync(f, '{"t":1}');
    const tx = backup.begin('creds');
    tx.touch(f, { secret: true });
    const id = tx.done();
    const { backup: undo } = await backup.restore(id);
    expect(backup.list().find((b) => b.id === undo).secret).toBe(true);
  });
});

describe('backups across processes', () => {
  it('processes backing up at the same moment never share an id', async () => {
    const f = prof('work', 'a.json');
    fs.writeFileSync(f, '{}');
    const lib = path.resolve(__dirname, '..', 'lib', 'backup.js');
    const script = `
      const backup = require(${JSON.stringify(lib)});
      const ids = [];
      for (let i = 0; i < 10; i++) { const tx = backup.begin('race'); tx.touch(${JSON.stringify(f)}); ids.push(tx.done()); }
      process.stdout.write(JSON.stringify(ids));`;
    const run = () => new Promise((resolve, reject) => {
      const c = spawn(process.execPath, ['-e', script], { env: { ...process.env, HOME: home, USERPROFILE: home } });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.on('error', reject);
      c.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}`))));
    });
    const ids = (await Promise.all([run(), run(), run()])).flat();
    expect(new Set(ids).size).toBe(30);
    expect(backup.list()).toHaveLength(30);
    for (const id of ids) expect(manifestOf(id).id).toBe(id);
  }, 60000);
});
