'use strict';

// Every JSON edit cchost makes goes through a transaction: the first touch of
// a file copies it into ~/.cchost-backups/<id>/, then the edit is written
// atomically with mode 0600. `cchost restore <id>` puts the copies back.
// Manifest v2 entries have a kind: 'file' (under ~/.claude*), 'repo-local'
// (<repo>/.claude/settings.local.json) or 'keychain' (a stored login: no
// path, put back through lib/keychain.js). Backups holding a secret are
// dropped after 7 days.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const errors = require('./errors');
const jsonfile = require('./jsonfile');

const KEEP = 30;
const SECRET_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ID_RE = /^\d{8}-\d{6}-\d{3}-[a-z0-9-]+$/;
const PATH_KINDS = ['file', 'repo-local'];
const KEYCHAIN_LABEL = 'Keychain login';

function root() {
  return path.join(os.homedir(), '.cchost-backups');
}

function ensureRoot() {
  fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && (fs.statSync(root()).mode & 0o777) !== 0o700) fs.chmodSync(root(), 0o700);
}

function stamp(now = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-` +
    `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${p(now.getMilliseconds(), 3)}`;
}

// Places cchost is allowed to write JSON into.
function allowedRoots() {
  const home = os.homedir();
  return [path.join(home, '.claude'), path.join(home, '.claude-profiles'), path.join(home, '.claude.json')];
}

function inside(p, rootPath) {
  const rel = path.relative(rootPath, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolved(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
    } catch {
      return file;
    }
  }
}

function realTarget(file) {
  const real = resolved(file);
  if (!allowedRoots().map(resolved).some((r) => inside(real, r))) {
    throw errors.refused(`Refusing to write ${file}: it resolves outside ~/.claude, ~/.claude-profiles and ~/.claude.json.`);
  }
  return real;
}

const writable = (file) => {
  try {
    realTarget(file);
    return true;
  } catch {
    return false;
  }
};

// <repo>/.claude/settings.local.json, reached without any link.
function repoLocalTarget(file) {
  const abs = path.resolve(file);
  if (path.basename(abs) !== 'settings.local.json' || path.basename(path.dirname(abs)) !== '.claude') {
    throw errors.refused(`Refusing ${file}: only <repo>/.claude/settings.local.json is backed up per repo.`);
  }
  if (resolved(abs) !== abs) throw errors.refused(`Refusing ${file}: it goes through a link.`);
  if (inside(resolved(os.homedir()), path.dirname(path.dirname(abs)))) {
    throw errors.refused(`Refusing ${file}: at home or above it, this is your user settings.`);
  }
  return abs;
}

const targetOf = (kind, file) => (kind === 'repo-local' ? repoLocalTarget(file) : realTarget(file));

function listIds() {
  try {
    return fs.readdirSync(root()).filter((n) => ID_RE.test(n)).sort().reverse();
  } catch {
    return [];
  }
}

// v1 manifests had no version and `files`, all plain files.
function entriesOf(m) {
  if (m.version === 2) return Array.isArray(m.entries) ? m.entries : [];
  if (m.version !== undefined && m.version !== 1) throw errors.refused('This backup was made by a newer cchost; update cchost to restore it.');
  return (m.files || []).map((f) => ({ kind: 'file', ...f }));
}

const expired = (m) => Boolean(m.secret) && Date.now() - Date.parse(m.createdAt) > SECRET_TTL_MS;

function prune() {
  listIds().forEach((id, i) => {
    let drop = i >= KEEP;
    if (!drop) {
      try {
        drop = expired(JSON.parse(fs.readFileSync(path.join(root(), id, 'manifest.json'), 'utf8')));
      } catch { /* unreadable: keep */ }
    }
    if (drop) fs.rmSync(path.join(root(), id), { recursive: true, force: true });
  });
}

function begin(op) {
  const slug = String(op).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'change';
  const base = `${stamp()}-${slug}`;
  const manifest = { version: 2, id: base, op, createdAt: new Date().toISOString(), entries: [] };
  const seen = new Set();
  let dir = null;

  // Made on first use; an id already taken (same millisecond) gets a random suffix.
  function open() {
    if (dir) return;
    ensureRoot();
    for (let id = base; ; id = `${base}-${crypto.randomBytes(3).toString('hex')}`) {
      try {
        fs.mkdirSync(path.join(root(), id), { mode: 0o700 });
      } catch (err) {
        if (err.code === 'EEXIST') continue;
        throw err;
      }
      manifest.id = id;
      dir = path.join(root(), id);
      return;
    }
  }

  function store(name, data) {
    const stored = `${manifest.entries.length}-${name}`;
    fs.writeFileSync(path.join(dir, stored), data, { mode: 0o600, flag: 'wx' });
    return stored;
  }

  function add(entry) {
    if (entry.secret) manifest.secret = true;
    manifest.entries.push(entry);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  }

  // Checks the path (kind rules, links) before copying anything.
  function touch(file, { kind = 'file', secret = false } = {}) {
    const real = targetOf(kind, file);
    if (seen.has(real)) return real;
    let st = null;
    try {
      st = fs.lstatSync(real);
    } catch { /* new file */ }
    if (st && !st.isFile()) throw errors.refused(`Refusing ${file}: it is not a plain file.`);
    open();
    const entry = { kind, path: real, stored: null, existed: Boolean(st) };
    if (st) {
      entry.mode = st.mode & 0o777;
      entry.stored = store(path.basename(real), fs.readFileSync(real));
    }
    if (secret) entry.secret = true;
    seen.add(real);
    add(entry);
    return real;
  }

  return {
    get id() { return manifest.id; },
    get used() { return manifest.entries.length > 0; },
    touch,
    // service and account stay in the 0600 manifest; list() never shows them.
    // existed: false records that there was no item (a restore deletes it).
    // dir: the config dir it belongs to, so a restore can check for sessions.
    keychain({ service, account, secret, existed = true, dir = null }) {
      open();
      add({
        kind: 'keychain', service, account: account || null, existed: Boolean(existed),
        stored: existed ? store('keychain', secret) : null, dir, secret: true,
      });
    },
    writeJson(file, mutate) {
      const real = touch(file);
      const data = jsonfile.readJson(real);
      const next = mutate(data) || data;
      jsonfile.write(real, `${JSON.stringify(next, null, 2)}\n`, 0o600);
      return next;
    },
    remove(file, opts) {
      const real = touch(file, opts);
      fs.rmSync(real, { force: true });
    },
    done() {
      if (manifest.entries.length) prune();
      return manifest.entries.length ? manifest.id : null;
    },
  };
}

function readManifest(id) {
  if (!ID_RE.test(id)) throw errors.refused(`Unknown backup "${id}". See: cchost backups`);
  try {
    return JSON.parse(fs.readFileSync(path.join(root(), id, 'manifest.json'), 'utf8'));
  } catch {
    throw errors.refused(`Unknown backup "${id}". See: cchost backups`);
  }
}

function list() {
  if (fs.existsSync(root())) {
    ensureRoot();
    prune();
  }
  const out = [];
  for (const id of listIds()) {
    try {
      const m = readManifest(id);
      const entries = entriesOf(m).map((e) => (e.kind === 'keychain'
        ? { kind: e.kind, path: null, label: KEYCHAIN_LABEL }
        : { kind: e.kind, path: e.path || null, label: null }));
      const files = entries.filter((e) => e.path).map((e) => e.path);
      out.push({ id, op: m.op, createdAt: m.createdAt, secret: Boolean(m.secret), files, entries });
    } catch { /* skip broken */ }
  }
  return out;
}

// The folder a restore needs: the profile folder for files in one, else the parent.
function folderOf(p) {
  const profilesRoot = resolved(path.join(os.homedir(), '.claude-profiles'));
  const rel = path.relative(profilesRoot, p);
  if (rel.includes(path.sep) && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return path.join(profilesRoot, rel.split(path.sep)[0]);
  }
  return path.dirname(p);
}

const KEYCHAIN_SERVICE_RE = /^Claude Code-credentials(?:-[0-9a-f]{8})?$/;

function checkKeychain(e) {
  const bad = !KEYCHAIN_SERVICE_RE.test(e.service || '')
    || (e.account !== null && e.account !== undefined && !/^[\w.@ +-]+$/.test(e.account))
    || (e.existed !== false && typeof e.stored !== 'string')
    || (e.dir !== null && e.dir !== undefined && (typeof e.dir !== 'string' || !path.isAbsolute(e.dir)));
  if (bad) throw errors.refused('This backup has a Keychain login entry cchost does not understand; not restoring it.');
  if (e.dir && !fs.existsSync(e.dir)) throw errors.refused(`${e.dir} no longer exists; not restoring its login.`);
}

function check(e) {
  if (e.kind === 'keychain') return checkKeychain(e);
  if (!PATH_KINDS.includes(e.kind)) throw errors.refused(`This backup has an entry of unknown kind "${e.kind}"; not restoring it.`);
  if (typeof e.path !== 'string' || !path.isAbsolute(e.path)) throw errors.refused('This backup has an entry without a valid path; not restoring it.');
  for (const need of [folderOf(e.path), path.dirname(e.path)]) {
    if (!fs.existsSync(need)) throw errors.refused(`${need} no longer exists; not restoring into it.`);
  }
  if (targetOf(e.kind, e.path) !== e.path) throw errors.refused(`${e.path} is now reached through a link; not restoring it.`);
  let st = null;
  try {
    st = fs.lstatSync(e.path);
  } catch { /* gone */ }
  if (st && !st.isFile()) throw errors.refused(`${e.path} is no longer a plain file; not restoring it.`);
}

const loginOf = (e) => (e.dir ? (path.basename(e.dir) === '.claude' ? 'default' : path.basename(e.dir)) : 'an account');

// A login kept in a file (Linux, Windows) rather than the Keychain.
const isLoginFile = (e) => PATH_KINDS.includes(e.kind) && typeof e.path === 'string' && path.basename(e.path) === '.credentials.json';

// Whether restoring this backup would change a stored login.
function holdsLogin(id) {
  return entriesOf(readManifest(id)).some((e) => e.kind === 'keychain' || isLoginFile(e));
}

async function liveOn(dir) {
  return require('./sessions').liveSessions({ configDir: dir });
}

function snapshotFile(file) {
  try {
    return { file, data: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777 };
  } catch {
    return { file, data: null, mode: 0o600 };
  }
}

// A login file gets user-only access (an ACL on Windows), as Claude does.
function secureLogin(file) {
  if (path.basename(file) === '.credentials.json') require('./env').secureFile(file);
}

function putBackFile(snap) {
  if (snap.data === null) fs.rmSync(snap.file, { force: true });
  else {
    jsonfile.write(snap.file, snap.data, snap.mode & 0o700);
    secureLogin(snap.file);
  }
}

// Undo steps run newest first. The id is the backup of the state before
// the restore; it is named when something could not be undone.
async function rollback(undo, err, txId) {
  const failed = [];
  for (const step of undo.reverse()) {
    try {
      await step();
    } catch (e) {
      failed.push(e.message);
    }
  }
  const msg = failed.length
    ? `${err.message} Undoing it failed too (${failed.join('; ')}).${txId ? ` Put things back as they were before the restore with: cchost restore ${txId}` : ''}`
    : `${err.message} Nothing was changed: every step was undone.`;
  throw Object.assign(errors.refused(msg), { rolledBack: !failed.length });
}

// Puts every entry of a backup back as it was: files with their mode minus
// any group or other access (these files hold secrets), Keychain logins
// through lib/keychain.js. Every entry is checked, and every login checked
// to fit, before anything is saved or written; logins are written before
// any is deleted. The current state is backed up first, and a failure
// half-way undoes the steps already done.
async function restore(id, { dryRun = false, live = liveOn } = {}) {
  const m = readManifest(id);
  const entries = entriesOf(m).map((e) => (e.kind === 'keychain' ? { ...e, existed: e.existed !== false } : e));
  entries.forEach(check);
  const plan = entries.map((e) => ({
    kind: e.kind,
    path: e.kind === 'keychain' ? null : e.path,
    login: e.kind === 'keychain' ? loginOf(e) : null,
    action: e.existed ? 'restore' : 'delete',
  }));
  if (dryRun) return { plan, backup: null };
  const logins = entries.filter((e) => e.kind === 'keychain');
  const dirs = new Set([
    ...logins.filter((e) => e.dir).map((e) => e.dir),
    ...entries.filter(isLoginFile).map((e) => path.dirname(e.path)),
  ]);
  for (const dir of dirs) {
    const found = await live(dir);
    if (found.length) {
      throw errors.refused(`Claude is running on ${loginOf({ dir })} (pid ${found.map((s) => s.pid).join(', ')}); quit it first, then restore.`);
    }
  }
  const keychain = logins.length ? require('./keychain') : null;
  const current = new Map();
  for (const e of logins) current.set(e, await keychain.find(e.service));
  const accountOf = (e) => (current.get(e).exists && current.get(e).account) || e.account || os.userInfo().username;
  const secretOf = (e) => fs.readFileSync(path.join(root(), id, e.stored), 'utf8');
  for (const e of logins.filter((x) => x.existed)) keychain.checkWritable(e.service, accountOf(e), secretOf(e));
  // The logins as they are now must fit too: an undo writes them back.
  for (const e of logins) {
    const now = current.get(e);
    const secret = now.exists ? await keychain.readSecret(e.service, now.account) : null;
    if (secret !== null) keychain.checkWritable(e.service, accountOf(e), secret);
    current.set(e, { ...now, secret });
  }

  const tx = begin(`restore-${id.slice(0, 15)}`);
  for (const e of logins) {
    const { account, secret } = current.get(e);
    tx.keychain({ service: e.service, account, secret, existed: secret !== null, dir: e.dir || null });
  }
  // A login as it was just now; one already so is left alone.
  const putBackLogin = (e) => async () => {
    const was = current.get(e);
    const now = await keychain.find(e.service);
    const text = now.exists ? await keychain.readSecret(e.service, now.account) : null;
    if (text === was.secret) return;
    if (was.secret === null) await keychain.remove(e.service, now.account);
    else await keychain.write(e.service, accountOf(e), was.secret);
  };
  const undo = [];
  try {
    for (const e of logins.filter((x) => x.existed)) {
      undo.push(putBackLogin(e));
      await keychain.write(e.service, accountOf(e), secretOf(e));
    }
    for (const e of entries.filter((x) => x.kind !== 'keychain')) {
      const opts = { kind: e.kind, secret: Boolean(m.secret) };
      const snap = snapshotFile(e.path);
      if (e.existed) {
        tx.touch(e.path, opts);
        undo.push(() => putBackFile(snap));
        jsonfile.write(e.path, fs.readFileSync(path.join(root(), id, e.stored)), (e.mode !== undefined ? e.mode : 0o600) & 0o700);
        secureLogin(e.path);
      } else if (fs.existsSync(e.path)) {
        undo.push(() => putBackFile(snap));
        tx.remove(e.path, opts);
      }
    }
    for (const e of logins.filter((x) => !x.existed)) {
      undo.push(putBackLogin(e));
      await keychain.remove(e.service, current.get(e).account);
    }
  } catch (err) {
    await rollback(undo, err, tx.done());
  }
  return { plan, backup: tx.done() };
}

module.exports = { begin, list, restore, holdsLogin, writable, readJson: jsonfile.readJson, root, stamp, KEEP, ID_RE };
