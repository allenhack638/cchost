import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import uiServer from '../lib/ui/server.js';
import cli from '../lib/cli/index.js';
import update from '../lib/update.js';
import backup from '../lib/backup.js';
import { createRequire } from 'node:module';

// The server's own instance, so a test can swap an action.
const actions = createRequire(import.meta.url)('../lib/actions.js');

// Raw http.request so tests control the Host header (fetch forbids it).
function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* html or text */ }
        resolve({ status: res.statusCode, headers: res.headers, text: data, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

const USER = 'cchost';
const PASS = 'correct-horse-9';

function cookieOf(res) {
  const set = res.headers['set-cookie'];
  return set ? set[0].split(';')[0] : null;
}

describe('cchost ui server', () => {
  let tmpHome;
  let originalHomedir;
  let originalLog;
  let server;
  let port;
  let cookie;

  beforeEach(async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ui-'));
    originalHomedir = os.homedir;
    os.homedir = () => tmpHome;
    originalLog = console.log;
    console.log = () => {};
    await cli.run(['add', 'work']);
    await cli.run(['add', 'kimi', '--custom', '--base-url=https://api.moonshot.ai/anthropic', '--token=sk-secret-token-123']);
    server = uiServer.createServer({ user: USER, pass: PASS });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    const login = await request(port, {
      method: 'POST', path: '/api/login', body: { user: USER, pass: PASS },
      headers: { Host: `127.0.0.1:${port}`, 'X-CCHost': '1', 'Content-Type': 'application/json' },
    });
    cookie = cookieOf(login);
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    os.homedir = originalHomedir;
    console.log = originalLog;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  const host = () => ({ Host: `127.0.0.1:${port}` });
  const auth = () => ({ ...host(), 'X-CCHost': '1', Cookie: cookie });
  const post = (p, body, extra = {}) => request(port, {
    method: 'POST', path: p, body, headers: { ...auth(), 'Content-Type': 'application/json', ...extra },
  });

  it('has a Repos view that reads folders by id', async () => {
    const page = (await request(port, { headers: { ...host(), Cookie: cookie } })).text;
    expect(page).toContain('href="#repos"');
    expect(page).toContain("api('/api/repos')");
    expect(page).toContain('/api/repo?');
    expect(page).toContain("action: 'repo-set'");
    expect(page).toContain("tab('mcp', 'MCP', d.mcp.length)");
    expect(page).toContain("kind === 'mcp' ? ['inherit', 'off']");
  });

  it('issues an HttpOnly, SameSite=Strict session cookie on sign-in', async () => {
    expect(cookie).toMatch(/^cchost_session=[0-9a-f]{64}$/);
    const res = await request(port, {
      method: 'POST', path: '/api/login', body: { user: USER, pass: PASS },
      headers: { ...host(), 'X-CCHost': '1', 'Content-Type': 'application/json' },
    });
    expect(res.headers['set-cookie'][0]).toMatch(/HttpOnly; SameSite=Strict; Path=\/; Max-Age=28800/);
  });

  it('shows the sign-in page without a session and the app with one', async () => {
    const out = await request(port, { headers: host() });
    expect(out.status).toBe(200);
    expect(out.text).toContain('Sign in');
    expect(out.text).not.toContain('id="view"');
    const inside = await request(port, { headers: { ...host(), Cookie: cookie } });
    expect(inside.text).toContain('id="view"');
    expect(inside.headers['content-security-policy']).toMatch(/default-src 'none'/);
    expect(inside.headers['content-security-policy']).toMatch(/script-src 'nonce-/);
    expect(inside.text).not.toContain('__NONCE__');
    expect(inside.text).not.toContain('/*__TOKENS__*/');
  });

  it('accepts a one-time sign-in link exactly once', async () => {
    const code = server.issueCode();
    const first = await request(port, { path: `/?code=${code}`, headers: host() });
    expect(first.status).toBe(303);
    expect(first.headers.location).toBe('/');
    expect(cookieOf(first)).toMatch(/^cchost_session=/);
    const again = await request(port, { path: `/?code=${code}`, headers: host() });
    expect(again.headers.location).toBe('/?expired=1');
    expect(again.headers['set-cookie']).toBeUndefined();
  });

  it('rejects wrong passwords and locks out after repeated failures', async () => {
    const bad = () => request(port, {
      method: 'POST', path: '/api/login', body: { user: USER, pass: 'nope' },
      headers: { ...host(), 'X-CCHost': '1', 'Content-Type': 'application/json' },
    });
    for (let i = 0; i < 4; i++) expect((await bad()).status).toBe(401);
    expect((await bad()).status).toBe(401);
    const locked = await request(port, {
      method: 'POST', path: '/api/login', body: { user: USER, pass: PASS },
      headers: { ...host(), 'X-CCHost': '1', 'Content-Type': 'application/json' },
    });
    expect(locked.status).toBe(429);
  });

  it('signs out', async () => {
    const out = await post('/api/logout', {});
    expect(out.headers['set-cookie'][0]).toMatch(/Max-Age=0/);
    expect((await request(port, { path: '/api/state', headers: auth() })).status).toBe(401);
  });

  it('rejects other Host headers (DNS rebinding)', async () => {
    const res = await request(port, { headers: { Host: `evil.example:${port}`, Cookie: cookie } });
    expect(res.status).toBe(403);
  });

  it('answers malformed paths with 404, not a server error', async () => {
    const res = await request(port, { method: 'GET', path: '//', headers: auth() });
    expect(res.status).toBe(404);
  });

  it('requires a session and the X-CCHost header on the API', async () => {
    expect((await request(port, { path: '/api/state', headers: { ...host(), 'X-CCHost': '1' } })).status).toBe(401);
    expect((await request(port, { path: '/api/state', headers: { ...host(), Cookie: cookie } })).status).toBe(403);
    expect((await request(port, { path: '/api/state', headers: { ...host(), 'X-CCHost': '1', Cookie: 'cchost_session=deadbeef' } })).status).toBe(401);
  });

  it('refuses cross-origin and non-JSON POSTs', async () => {
    const body = { action: 'remove', profile: 'work', confirm: 'work' };
    expect((await post('/api/apply', body, { Origin: 'http://evil.example' })).status).toBe(403);
    expect((await post('/api/apply', body, { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect(fs.existsSync(path.join(tmpHome, '.claude-profiles', 'work'))).toBe(true);
  });

  it('includes an available update in the state', async () => {
    update.writeCache({ checkedAt: Date.now(), latest: '99.0.0' });
    const res = await request(port, { path: '/api/state', headers: auth() });
    expect(res.json.update).toMatchObject({ latest: '99.0.0' });
  });

  it('reports state without endpoint tokens', async () => {
    const res = await request(port, { path: '/api/state', headers: auth() });
    expect(res.text).not.toContain('sk-secret-token-123');
    const kimi = res.json.profiles.find((p) => p.name === 'kimi');
    expect(kimi).toMatchObject({ kind: 'endpoint', endpoint: 'api.moonshot.ai' });
    expect(res.json.profiles.find((p) => p.name === 'work').resources.skills).toBe('shared');
  });

  it('previews without changing anything, then applies and logs activity', async () => {
    const skills = path.join(tmpHome, '.claude-profiles', 'work', 'skills');
    const preview = await post('/api/preview', { action: 'unlink', profile: 'work', groups: ['tools'] });
    expect(preview.json.lines.map((l) => l.resource)).toEqual(['skills', 'agents', 'commands']);
    expect(fs.lstatSync(skills).isSymbolicLink()).toBe(true);

    const applied = await post('/api/apply', { action: 'unlink', profile: 'work', groups: ['tools'] });
    expect(applied.json.entry).toMatchObject({ ok: true, title: 'Make tools private · work' });
    expect(fs.lstatSync(skills).isSymbolicLink()).toBe(false);
    expect(applied.json.state.profiles.find((p) => p.name === 'work').resources.skills).toBe('private');

    const activity = await request(port, { path: '/api/activity', headers: auth() });
    expect(activity.json.activity).toHaveLength(1);
  });

  it('flags private content on share, then shares it with a backup', async () => {
    const pdir = path.join(tmpHome, '.claude-profiles', 'work');
    fs.unlinkSync(path.join(pdir, 'CLAUDE.md'));
    fs.writeFileSync(path.join(pdir, 'CLAUDE.md'), '# work only');
    const plain = await post('/api/preview', { action: 'link', profile: 'work', groups: ['config'] });
    const held = plain.json.lines.find((l) => l.resource === 'CLAUDE.md');
    expect(held).toMatchObject({ kind: 'warn', code: 'private-content' });
    expect(plain.json.lines.some((l) => l.kind === 'change')).toBe(false);

    const withBackup = await post('/api/preview', { action: 'link', profile: 'work', groups: ['config'], backup: true });
    expect(withBackup.json.lines.find((l) => l.resource === 'CLAUDE.md')).toMatchObject({ kind: 'change' });
    const applied = await post('/api/apply', { action: 'link', profile: 'work', groups: ['config'], backup: true });
    expect(applied.json.entry).toMatchObject({ ok: true, title: 'Share config (with backup) · work' });
    const backups = fs.readdirSync(pdir).filter((f) => f.startsWith('CLAUDE.md.cchost-backup-'));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(pdir, backups[0]), 'utf8')).toBe('# work only');
  });

  it('refuses to remove a profile without the typed name', async () => {
    const res = await post('/api/apply', { action: 'remove', profile: 'work' });
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ stale: false, error: expect.stringMatching(/confirm/) });
    expect(res.json.entry.ok).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, '.claude-profiles', 'work'))).toBe(true);
    const ok = await post('/api/apply', { action: 'remove', profile: 'work', confirm: 'work' });
    expect(ok.json.entry.ok).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.claude-profiles', 'work'))).toBe(false);
  });

  it('adds a private endpoint profile and validates names', async () => {
    const bad = await post('/api/preview', { action: 'add', name: 'bad name' });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/whitespace/);

    const res = await post('/api/apply', {
      action: 'add', name: 'or', private: ['config'],
      endpoint: { base_url: 'https://openrouter.ai/api', auth_token: 'sk-or-1' },
    });
    expect(res.json.entry.ok).toBe(true);
    expect(res.text).not.toContain('sk-or-1');
    const p = res.json.state.profiles.find((x) => x.name === 'or');
    expect(p).toMatchObject({ kind: 'endpoint', endpoint: 'openrouter.ai' });
    expect(p.resources['settings.json']).toBe('private');
    expect(p.resources.skills).toBe('shared');
  });

  it('lists MCP servers with secrets masked, and copies them through preview and apply', async () => {
    const SECRET = 'SENTINEL-mcp-secret-0123456789abc';
    const f = path.join(tmpHome, '.claude-profiles', 'kimi', '.claude.json');
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { db: { command: 'db', args: ['--api-key', SECRET], env: { K: SECRET }, headers: { A: SECRET } } } }));
    const list = await request(port, { path: '/api/mcp', headers: auth() });
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(SECRET);
    const kimi = list.json.targets.find((t) => t.target === 'kimi');
    expect(kimi.servers[0]).toMatchObject({ name: 'db', envKeys: ['K'], headerKeys: ['A'] });
    expect(kimi.servers[0].fp).toMatch(/^[0-9a-f]{12}$/);

    const body = { action: 'mcp-copy', from: 'kimi', to: ['work'], servers: ['db'] };
    const prev = await post('/api/preview', body);
    expect(prev.json.lines[0]).toMatchObject({ kind: 'change', text: 'copy to work' });
    expect(fs.existsSync(path.join(tmpHome, '.claude-profiles', 'work', '.claude.json'))).toBe(false);
    const res = await post('/api/apply', body);
    expect(res.json.entry).toMatchObject({ ok: true, title: 'Copy db · kimi → work' });
    expect(res.text).not.toContain(SECRET);
    const work = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude-profiles', 'work', '.claude.json'), 'utf8'));
    expect(work.mcpServers.db.env.K).toBe(SECRET);

    const backups = await request(port, { path: '/api/backups', headers: auth() });
    expect(backups.json.backups[0].files).toEqual([path.join('~', '.claude-profiles', 'work', '.claude.json')]);
    const undo = await post('/api/apply', { action: 'restore', id: backups.json.backups[0].id });
    expect(undo.json.entry.ok).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.claude-profiles', 'work', '.claude.json'))).toBe(false);
  });

  it('previews return expect hashes; a stale apply is a 409 that changes nothing', async () => {
    const SECRET = 'SENTINEL-stale-secret-77aa66bb55cc';
    const f = path.join(tmpHome, '.claude-profiles', 'kimi', '.claude.json');
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { db: { command: 'db', env: { K: SECRET } } } }));
    const work = path.join(tmpHome, '.claude-profiles', 'work', '.claude.json');
    fs.writeFileSync(work, JSON.stringify({ numStartups: 1 }));
    const body = { action: 'mcp-copy', from: 'kimi', to: ['work'], servers: ['db'] };
    const prev = await post('/api/preview', body);
    expect(prev.status).toBe(200);
    expect(Object.values(prev.json.expect)).toContain(crypto.createHash('sha256').update(fs.readFileSync(work)).digest('hex'));
    expect(prev.text).not.toContain(SECRET);

    fs.writeFileSync(work, JSON.stringify({ numStartups: 2 }));
    const stale = await post('/api/apply', { ...body, expect: prev.json.expect });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ stale: true });
    expect(stale.text).not.toContain(SECRET);
    expect(JSON.parse(fs.readFileSync(work, 'utf8'))).toEqual({ numStartups: 2 });

    const again = await post('/api/preview', body);
    const ok = await post('/api/apply', { ...body, expect: again.json.expect });
    expect(ok.status).toBe(200);
    expect(ok.json.entry.ok).toBe(true);
    expect(ok.text).not.toContain(SECRET);
    expect(JSON.parse(fs.readFileSync(work, 'utf8')).mcpServers.db.env.K).toBe(SECRET);

    expect((await post('/api/apply', { ...body, expect: { 'not/absolute': 'x' } })).status).toBe(400);
  });

  it('a source file Claude rewrites after the preview does not make the apply stale', async () => {
    const src = path.join(tmpHome, '.claude-profiles', 'kimi', '.claude.json');
    fs.writeFileSync(src, JSON.stringify({ numStartups: 1, mcpServers: { db: { command: 'db' } } }));
    const work = path.join(tmpHome, '.claude-profiles', 'work', '.claude.json');
    const body = { action: 'mcp-copy', from: 'kimi', to: ['work'], servers: ['db'] };
    const prev = await post('/api/preview', body);
    expect(Object.keys(prev.json.expect)).not.toContain(fs.realpathSync(src));
    fs.writeFileSync(src, JSON.stringify({ numStartups: 2, mcpServers: { db: { command: 'db' } } }));
    const ok = await post('/api/apply', { ...body, expect: prev.json.expect });
    expect(ok.status).toBe(200);
    expect(JSON.parse(fs.readFileSync(work, 'utf8')).mcpServers.db.command).toBe('db');
  });

  it('runs one apply at a time', async () => {
    const original = actions.ACTIONS.unpin;
    let running = 0;
    let most = 0;
    actions.ACTIONS.unpin = async () => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 30));
      running--;
      return [{ n: null, resource: null, label: 'pin', kind: 'same', text: 'ok' }];
    };
    try {
      const res = await Promise.all([1, 2, 3].map(() => post('/api/apply', { action: 'unpin' })));
      expect(res.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(most).toBe(1);
    } finally {
      actions.ACTIONS.unpin = original;
    }
  });

  it('answers apply failures with their status, not 200', async () => {
    const res = await post('/api/apply', { action: 'restore', id: 'nope' });
    expect(res.status).toBe(409);
    expect(res.json.stale).toBe(false);
    expect(res.json.entry.ok).toBe(false);
    const act = await request(port, { path: '/api/activity', headers: auth() });
    expect(act.json.activity[0].ok).toBe(false);
  });

  it('previews a login move but refuses to apply it', async () => {
    await cli.run(['add', 'home']);
    const prev = await post('/api/preview', { action: 'login-move', from: 'work', to: 'home' });
    expect(prev.status).toBe(200);
    expect(prev.json.lines.some((l) => /cchost login move work home/.test(l.text))).toBe(true);
    const ep = await post('/api/preview', { action: 'login-move', from: 'work', to: 'kimi' });
    expect(ep.status).toBe(409);
    expect(ep.json.error).toMatch(/custom endpoint/);
    const ap = await post('/api/apply', { action: 'login-move', from: 'work', to: 'home' });
    expect(ap.status).toBe(409);
    expect(ap.json.error).toMatch(/terminal/);
  });

  it('lists path-less backup kinds and never sends Keychain details', async () => {
    const SECRET = 'SENTINEL-keychain-5544332211';
    const tx = backup.begin('login-move');
    tx.keychain({ service: `svc-${SECRET}`, account: `acct-${SECRET}`, secret: SECRET });
    const id = tx.done();
    const list = await request(port, { path: '/api/backups', headers: auth() });
    expect(list.text).not.toContain(SECRET);
    const b = list.json.backups.find((x) => x.id === id);
    expect(b).toMatchObject({ files: [], secret: true, entries: [{ kind: 'keychain', path: null, label: 'Keychain login' }] });
    const prev = await post('/api/preview', { action: 'restore', id });
    expect(prev.status).toBe(409);
    expect(prev.text).not.toContain(SECRET);
    const ap = await post('/api/apply', { action: 'restore', id });
    expect(ap.status).toBe(409);
    expect(ap.json.stale).toBe(false);
    expect(ap.text).not.toContain(SECRET);
    const act = await request(port, { path: '/api/activity', headers: auth() });
    expect(act.text).not.toContain(SECRET);
  });

  it('names the existing account and refuses sharing changes on it', async () => {
    fs.writeFileSync(path.join(tmpHome, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'me@example.com' } }));
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.claude', '.credentials.json'), '{}');
    let st = await request(port, { path: '/api/state', headers: auth() });
    expect(st.json.existing).toMatchObject({ found: true, loggedIn: true, name: null, email: 'm*********.com' });
    const res = await post('/api/apply', { action: 'add', name: 'personal', existing: true });
    expect(res.json.entry.ok).toBe(true);
    const me = res.json.state.profiles.find((p) => p.name === 'personal');
    expect(me).toMatchObject({ alias: true, shared: 7 });
    const link = await post('/api/preview', { action: 'link', profile: 'personal' });
    expect(link.status).toBe(409);
    const rm = await post('/api/apply', { action: 'remove', profile: 'personal', confirm: 'personal' });
    expect(rm.json.entry.ok).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.claude.json'))).toBe(true);
  });

  it('pins and unpins folders through preview and apply, and lists them in state', async () => {
    const repo = path.join(tmpHome, 'src', 'api');
    fs.mkdirSync(repo, { recursive: true });
    const pv = await post('/api/preview', { action: 'pin', profile: 'work', dir: '~/src/api' });
    expect(pv.json.lines[0].text).toContain(`pin ${path.join('~', 'src', 'api')} and its subfolders to work`);
    expect((await request(port, { path: '/api/state', headers: auth() })).json.pins).toEqual([]);
    const ap = await post('/api/apply', { action: 'pin', profile: 'work', dir: '~/src/api' });
    expect(ap.json.entry.ok).toBe(true);
    const st = (await request(port, { path: '/api/state', headers: auth() })).json;
    expect(st.pins).toMatchObject([{ profile: 'work', short: path.join('~', 'src', 'api'), exists: true }]);
    const bad = await post('/api/preview', { action: 'pin', profile: 'ghost', dir: '~/src/api' });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect((await post('/api/preview', { action: 'pin', profile: 'work', dir: 42 })).status).toBe(400);
    const un = await post('/api/apply', { action: 'unpin', dir: st.pins[0].dir });
    expect(un.json.entry.ok).toBe(true);
    expect((await request(port, { path: '/api/state', headers: auth() })).json.pins).toEqual([]);
  });

  it('searches every account, never sends tool output, and needs the session', async () => {
    const SENT = 'sk-TOOL-SENTINEL-998877';
    const cwd = path.join(tmpHome, 'src', 'api');
    fs.mkdirSync(cwd, { recursive: true });
    const id = 'abcd1234-0000-0000-0000-000000000001';
    const dir = path.join(tmpHome, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), [
      { type: 'user', cwd, sessionId: id, timestamp: '2026-11-01T00:00:00Z', message: { role: 'user', content: 'why is the redis cache stale' } },
      { type: 'user', cwd, sessionId: id, timestamp: '2026-11-01T00:00:01Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: `redis ${SENT}` }] } },
      { type: 'assistant', cwd, sessionId: id, timestamp: '2026-11-01T00:00:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'TTL is in ms' }] } },
    ].map((l) => JSON.stringify(l)).join('\n'));
    fs.writeFileSync(path.join(tmpHome, '.claude-profiles', 'work', 'history.jsonl'), `${JSON.stringify({ display: 'x', timestamp: 1, project: cwd, sessionId: id })}\n`);

    const noSession = await request(port, { path: '/api/find?q=redis', headers: { ...host(), 'X-CCHost': '1' } });
    expect(noSession.status).toBe(401);
    const empty = await request(port, { path: '/api/find?q=', headers: auth() });
    expect(empty.json.results).toEqual([]);
    const r = await request(port, { path: '/api/find?q=redis', headers: auth() });
    expect(r.status).toBe(200);
    expect(r.json.scope.source).toBe('global');
    expect(r.json.results).toMatchObject([{ id, accounts: ['work'], where: 'prompt' }]);
    expect(JSON.stringify(r.json)).not.toContain(SENT);
    expect((await request(port, { path: `/api/find?q=${SENT}`, headers: auth() })).json.total).toBe(0);
    const scoped = await request(port, { path: '/api/find?q=redis&profile=kimi', headers: auth() });
    expect(scoped.json.total).toBe(0);
    const multi = await request(port, { path: '/api/find?q=redis&profile=kimi&profile=work', headers: auth() });
    expect(multi.json.scope.accounts).toEqual(['kimi', 'work']);
    expect(multi.json.total).toBe(1);
    expect((await request(port, { path: '/api/find?q=redis&profile=kimi,work', headers: auth() })).json.total).toBe(1);
    expect((await request(port, { path: '/api/find?q=redis&profile=ghost', headers: auth() })).status).toBeGreaterThanOrEqual(400);
    const bad = await request(port, { path: '/api/find?q=redis&since=soon', headers: auth() });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(bad.json)).not.toContain('at ');
  });

  it('fixes one named doctor issue, and needs confirmation for unsafe fixes', async () => {
    // A missing resource link is a safe fix; a corrupt .claude.json needs --force.
    fs.rmSync(path.join(tmpHome, '.claude-profiles', 'work', 'skills'));
    fs.writeFileSync(path.join(tmpHome, '.claude-profiles', 'work', '.claude.json'), '{nope');

    const one = await post('/api/apply', { action: 'doctor-fix', name: '"work" skills/' });
    expect(one.json.entry).toMatchObject({ ok: true, title: 'Fix "work" skills/' });
    expect(fs.lstatSync(path.join(tmpHome, '.claude-profiles', 'work', 'skills')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(tmpHome, '.claude-profiles', 'work', '.claude.json'), 'utf8')).toBe('{nope');

    const refused = await post('/api/preview', { action: 'doctor-fix', name: '"work" .claude.json' });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/needs confirmation/);
    const forced = await post('/api/apply', { action: 'doctor-fix', name: '"work" .claude.json', force: true });
    expect(forced.json.entry.ok).toBe(true);
    expect(fs.readFileSync(path.join(tmpHome, '.claude-profiles', 'work', '.claude.json'), 'utf8')).toBe('{}');
  });
});

describe('cchost ui server — doctor', () => {
  it('runs doctor checks for the current home without blocking', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ui-doc-'));
    const originalHomedir = os.homedir;
    os.homedir = () => tmpHome;
    const server = uiServer.createServer({ user: USER, pass: PASS });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const login = await request(port, {
        method: 'POST', path: '/api/login', body: { user: USER, pass: PASS },
        headers: { Host: `127.0.0.1:${port}`, 'X-CCHost': '1', 'Content-Type': 'application/json' },
      });
      const headers = { Host: `127.0.0.1:${port}`, 'X-CCHost': '1', Cookie: cookieOf(login) };
      const doctorP = request(port, { path: '/api/doctor', headers });
      // A state request answers while doctor is still running in its child.
      const state = await request(port, { path: '/api/state', headers });
      expect(state.status).toBe(200);
      const doc = await doctorP;
      expect(doc.status).toBe(200);
      expect(doc.json.checks.find((c) => c.name === '~/.claude-profiles/')).toBeTruthy();
    } finally {
      await new Promise((r) => server.close(r));
      os.homedir = originalHomedir;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 60000);
});

describe('randomPassword', () => {
  it('is 16 unambiguous characters in 4 groups', () => {
    const pw = uiServer.randomPassword();
    expect(pw).toMatch(/^[a-zA-Z2-9]{4}(-[a-zA-Z2-9]{4}){3}$/);
    expect(pw).not.toMatch(/[01lIoO]/);
  });
});

// The Repos page's pending-edit logic, run on its own from page.html.
describe('Repos page pending edits', () => {
  const html = fs.readFileSync(new URL('../lib/ui/page.html', import.meta.url), 'utf8');
  const src = html.slice(html.indexOf('  function prunePending('), html.indexOf('  function setPending('));
  const MCP_TEXT = { on: 'on', denied: 'off', 'plugin-off': 'off (plugin off)', 'tools-hidden': 'on, tools hidden' };
  const rowKey = (kind, row) => (kind === 'plugin' ? row.id : row.key);
  const load = (detail) => {
    const repoUi = { id: 'r1', detail };
    const pendingBy = new Map();
    // eslint-disable-next-line no-new-func
    const f = new Function('repoUi', 'pendingBy', 'MCP_TEXT', 'rowKey', `${src}\nreturn { prunePending, after, rowPending, pending, pkey };`);
    return f(repoUi, pendingBy, MCP_TEXT, rowKey);
  };
  const plugin = { id: 'p@m', installed: true, locked: false, values: { user: false }, effective: false, source: 'user' };
  const server = { key: 'plugin:p:srv', plugin: 'p@m', locked: false, values: {}, status: 'plugin-off', effective: 'off', ifInherit: 'plugin-off', ifPluginOn: 'tools-hidden' };
  const detail = { skills: [], plugins: [plugin], mcp: [server] };

  it('keeps an unsaved MCP edit when the folder is reloaded', () => {
    const ui = load(detail);
    ui.pending().set(ui.pkey('mcp', server.key), { kind: 'mcp', key: server.key, value: 'off' });
    ui.prunePending(ui.pending(), detail);
    expect(ui.pending().size).toBe(1);
  });

  it('a plugin server follows its plugin\'s pending change, keeping its own block', () => {
    const ui = load(detail);
    expect(ui.after('mcp', server).v).toBe('off (plugin off)');
    ui.pending().set(ui.pkey('plugin', plugin.id), { kind: 'plugin', key: plugin.id, value: true });
    expect(ui.after('mcp', server).v).toBe('on, tools hidden');
    expect(ui.rowPending('mcp', server)).toBe(true);
  });
});
