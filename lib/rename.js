'use strict';

// `cchost rename <old> <new>`: renames a profile with its login. Claude Code
// names a profile's Keychain item after the config dir's path, so the login
// is copied to the new name's item and read back before the folder is
// renamed, and the old item is deleted last. Plugin files that hold the
// folder's absolute path, pins, the existing account's name and the search
// index follow. Any failure undoes every step done so far. Undo is
// `cchost rename <new> <old>`.

const fs = require('fs');
const os = require('os');
const path = require('path');

const profiles = require('./profiles');
const keychain = require('./keychain');
const backupLib = require('./backup');
const jsonfile = require('./jsonfile');
const pinsLib = require('./pins');
const paths = require('./paths');
const errors = require('./errors');
const lock = require('./lock');

const PLUGIN_FILES = ['installed_plugins.json', 'known_marketplaces.json'];
const RC_FILES = ['.zshrc', '.bashrc', path.join('.config', 'fish', 'config.fish')];
const KEEP_RENAMES = 20;
const INDEX_DIR = '.cchost-index';

const line = (kind, text, label = 'rename') => ({ n: null, resource: null, label, kind, text });

const liveOn = (dir) => require('./sessions').liveSessions({ configDir: dir });

// Every string in `value` that is `from` or a path under it, rewritten to
// `to`. Either separator matches (Windows paths are often written with /),
// and the replacement keeps the separator the string used.
function rewritePaths(value, from, to, { caseInsensitive = paths.CASE_INSENSITIVE } = {}) {
  const norm = (s) => s.replace(/\\/g, '/');
  const fold = (s) => (caseInsensitive ? s.toLowerCase() : s);
  const base = fold(norm(from).replace(/\/+$/, ''));
  const len = from.replace(/[\\/]+$/, '').length;
  let count = 0;
  const walk = (v) => {
    if (typeof v === 'string') {
      const n = fold(norm(v));
      if (n !== base && !n.startsWith(`${base}/`)) return v;
      count++;
      const head = v.slice(0, len);
      const target = head.includes('\\') ? to.replace(/\//g, '\\') : (head.includes('/') ? norm(to) : to);
      return target + v.slice(len);
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x);
      return out;
    }
    return v;
  };
  return { value: walk(value), count };
}

// [from, to] for every spelling the old folder may have been recorded under.
function pathPairs(oldDir, newName) {
  return paths.spellings(oldDir).map((s) => [s, path.join(path.dirname(s), newName)]);
}

function readRenames() {
  const list = profiles.readRegistry().renamed;
  return Array.isArray(list) ? list.filter((r) => r && typeof r.from === 'string' && typeof r.to === 'string') : [];
}

// A profile created under a name that was renamed away is not a leftover.
function forgetRename(name) {
  const list = readRenames();
  if (list.some((r) => r.from === name)) {
    const rest = list.filter((r) => r.from !== name);
    profiles.setRegistryKey('renamed', rest.length ? rest : undefined);
  }
}

// Folders renamed away that exist again: something started Claude with the
// old path. For doctor.
function reappeared() {
  return readRenames().filter((r) => {
    try {
      return fs.statSync(profiles.profileDir(r.from)).isDirectory();
    } catch {
      return false;
    }
  });
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Lines in the shell startup files that use the old path or launch the old
// name. Read only; line numbers, never the lines themselves.
// oldDir null: only launches by name (the existing account keeps its path).
function rcMentions(oldName, oldDir, home = os.homedir()) {
  const end = '(?![\\w.@+-])';
  const res = [new RegExp(`(?:^|[\\s;'"(&|])(?:cchost|cc)\\s+(?:use\\s+)?${escapeRe(oldName)}${end}`)];
  if (oldDir) {
    const rel = `.claude-profiles/${oldName}`;
    const forms = new Set([...paths.spellings(oldDir), `~/${rel}`, `$HOME/${rel}`, `\${HOME}/${rel}`]);
    res.push(new RegExp(`(?:${[...forms].map(escapeRe).join('|')})${end}`));
  }
  const out = [];
  for (const rc of RC_FILES) {
    const file = path.join(home, rc);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = [];
    text.split(/\r?\n/).forEach((l, i) => {
      if (res.some((re) => re.test(l))) lines.push(i + 1);
    });
    if (lines.length) out.push({ file: `~/${rc.split(path.sep).join('/')}`, lines });
  }
  return out;
}

// Pinned folders whose .cchost file names the old profile.
function pinFilesNaming(oldName) {
  const reg = profiles.readRegistry();
  const dirs = new Set([
    ...Object.keys(reg.pins && typeof reg.pins === 'object' ? reg.pins : {}),
    ...(Array.isArray(reg.ignoredPinFiles) ? reg.ignoredPinFiles : []),
  ]);
  const out = [];
  for (const dir of dirs) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, pinsLib.FILE);
    try {
      const names = fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
      if (names.includes(oldName)) out.push(file);
    } catch { /* none */ }
  }
  return out;
}

function exportedHere(oldDir) {
  const v = process.env.CLAUDE_CONFIG_DIR;
  return Boolean(v) && paths.keyOf(paths.realpath(v)) === paths.keyOf(paths.realpath(oldDir));
}

function hints({ oldName, newName, kind, oldDir, newDir }) {
  const out = [];
  const moved = kind === 'folder';
  for (const f of pinFilesNaming(oldName)) out.push(line('warn', `${paths.shortPath(f)} still says "${oldName}"; change it to "${newName}"`, 'pin file'));
  for (const r of rcMentions(oldName, moved ? oldDir : null)) {
    const what = moved ? `${newName} / ${paths.shortPath(newDir)}` : newName;
    out.push(line('warn', `${r.file} line ${r.lines.join(', ')} use${r.lines.length === 1 ? 's' : ''} the old name${moved ? ' or path' : ''}; change ${r.lines.length === 1 ? 'it' : 'them'} to ${what}`, 'shell'));
  }
  if (moved && exportedHere(oldDir)) out.push(line('warn', `this terminal has CLAUDE_CONFIG_DIR set to the old path; open a new one or: export CLAUDE_CONFIG_DIR=${paths.shortPath(newDir)}`, 'shell'));
  return out;
}

// Search extracts record which accounts saw a session by name.
function indexDirs() {
  const dirs = new Set(profiles.listProfiles().map((p) => path.join(p.dir, INDEX_DIR)));
  dirs.add(path.join(profiles.defaultClaudeDir(), INDEX_DIR));
  dirs.add(path.join(profiles.baseDir(), INDEX_DIR, 'unknown'));
  return [...dirs];
}

// Renames an account in every extract; one that can't be rewritten is
// deleted (the next search rebuilds it). Returns how many changed; each
// changed file's old contents go into `changed` when given.
function renameIndexAccount(from, to, changed = null) {
  let count = 0;
  for (const dir of indexDirs()) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch {
      continue;
    }
    for (const n of names) {
      const file = path.join(dir, n);
      let raw = null;
      try {
        raw = fs.readFileSync(file);
        const rec = JSON.parse(raw.toString('utf8'));
        if (!rec || !rec.accounts || typeof rec.accounts !== 'object' || !(from in rec.accounts)) continue;
        if (changed) changed.push({ file, data: raw, mode: 0o600 });
        const accounts = { ...rec.accounts };
        const ts = accounts[from];
        delete accounts[from];
        accounts[to] = Math.max(Number(accounts[to]) || 0, Number(ts) || 0);
        const tmp = `${file}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify({ ...rec, accounts }), { mode: 0o600 });
        fs.renameSync(tmp, file);
        count++;
      } catch {
        if (changed && raw !== null && !changed.some((c) => c.file === file)) changed.push({ file, data: raw, mode: 0o600 });
        fs.rmSync(file, { force: true });
        count++;
      }
    }
  }
  return count;
}

// Which plugin files mention the old folder, and how often.
function pluginRewrites(dir, pairs) {
  const pluginsDir = path.join(dir, 'plugins');
  try {
    if (fs.lstatSync(pluginsDir).isSymbolicLink()) return [];
  } catch {
    return [];
  }
  const out = [];
  for (const name of PLUGIN_FILES) {
    const file = path.join(pluginsDir, name);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    let count = 0;
    for (const [from, to] of pairs) count += rewritePaths(data, from, to).count;
    if (count) out.push({ name, count });
  }
  return out;
}

function resolveOld(name) {
  profiles.validateProfileName(name);
  const dir = profiles.profileDir(name);
  if (fs.existsSync(dir)) return { kind: 'folder', dir };
  if (profiles.isAlias(name)) return { kind: 'alias', dir: profiles.defaultClaudeDir() };
  throw errors.notFound(`Profile "${name}" does not exist.`);
}

// Everything that can be checked without reading a secret.
async function inspect(oldName, newName, { platform = process.platform, live = liveOn } = {}) {
  if (typeof oldName !== 'string' || !oldName || typeof newName !== 'string' || !newName) {
    throw errors.usage('Usage: cchost rename <old> <new>');
  }
  const old = resolveOld(oldName);
  profiles.validateProfileName(newName);
  const newDir = old.kind === 'folder' ? profiles.profileDir(newName) : old.dir;
  const problems = [];
  if (oldName === newName) problems.push(`"${oldName}" already has that name.`);
  else if (paths.keyOf(profiles.profileDir(oldName)) === paths.keyOf(profiles.profileDir(newName))) {
    problems.push('Names that differ only in upper and lower case are not supported here; rename to another name first.');
  } else if (fs.existsSync(profiles.profileDir(newName))) problems.push(`Profile "${newName}" already exists.`);
  else if (profiles.isAlias(newName)) problems.push(`"${newName}" is already the name of your existing account.`);
  const info = { oldName, newName, kind: old.kind, oldDir: old.dir, newDir, problems, store: null, plugins: [], pairs: [] };
  if (old.kind === 'alias' || problems.length) return info;

  for (const s of await live(old.dir)) {
    problems.push(`Claude is running on "${oldName}" (pid ${s.pid}); quit it first.`);
  }
  info.endpoint = require('./env').hasEnvConfig(old.dir);
  if (platform === 'darwin') {
    try {
      const from = keychain.storeFor({ dir: old.dir, name: oldName }, platform);
      const to = keychain.storeFor({ dir: newDir, name: newName }, platform);
      const [f, t] = await Promise.all([from.find(), to.find()]);
      if (await from.hasOverflow()) problems.push(`The login of "${oldName}" is split over several Keychain items; cchost can't move it safely.`);
      if (t.exists) {
        problems.push(`The Keychain already has a login for a profile at ${paths.shortPath(newDir)} (left from an earlier profile named "${newName}"); cchost won't overwrite it. Pick another name.`);
      }
      // A .credentials.json alone just moves with the folder.
      if (f.exists && from.strayProblem) problems.push(from.strayProblem);
      info.store = f.exists ? { from, to } : null;
    } catch (err) {
      problems.push(err.message);
    }
  }
  info.pairs = pathPairs(old.dir, newName);
  info.plugins = pluginRewrites(old.dir, info.pairs);
  return info;
}

function describe(info, done) {
  const { oldName, newName, kind, oldDir, newDir } = info;
  const v = (a, b) => (done ? b : a);
  const lines = [];
  if (kind === 'alias') {
    lines.push(line('change', `${v('rename', 'renamed')} your existing account from "${oldName}" to "${newName}"; ~/.claude is not moved`));
  } else {
    lines.push(line('change', `${v('rename', 'renamed')} ${paths.shortPath(oldDir)} to ${paths.shortPath(newDir)}`));
    if (info.store) lines.push(line('change', `${v('move', 'moved')} its Keychain login to the new path (copied and checked before the old one is deleted)`, 'login'));
    else if (info.endpoint) lines.push(line('same', 'custom endpoint: its token moves with the folder', 'login'));
    else lines.push(line('same', 'no Keychain login to move; a .credentials.json moves with the folder', 'login'));
    for (const p of info.plugins) lines.push(line('change', `${v('rewrite', 'rewrote')} ${p.count} path${p.count === 1 ? '' : 's'} in plugins/${p.name}`, 'plugins'));
  }
  const pins = Object.values(profiles.readRegistry().pins || {}).filter((p) => p === oldName).length;
  if (pins) lines.push(line('change', `${v('point', 'pointed')} ${pins} pinned folder${pins === 1 ? '' : 's'} at "${newName}"`, 'pins'));
  return lines;
}

// Preview: reads attributes only, never a stored login.
async function preview(oldName, newName, opts = {}) {
  const info = await inspect(oldName, newName, opts);
  const lines = info.problems.map((p) => line('error', p));
  if (!info.problems.length) {
    lines.push(...describe(info, false));
    lines.push(line('info', 'search index entries for the old name are renamed too', 'index'));
    lines.push(...hints(info));
    lines.push(line('info', `undo afterwards: cchost rename ${newName} ${oldName}`, 'undo'));
  }
  return lines;
}

function snapshotFile(file) {
  try {
    const st = fs.statSync(file);
    return { file, data: fs.readFileSync(file), mode: st.mode & 0o777 };
  } catch {
    return { file, data: null, mode: 0o600 };
  }
}

function putBack(snap) {
  const now = snapshotFile(snap.file);
  if (now.data === null ? snap.data === null : snap.data !== null && now.data.equals(snap.data)) return;
  if (snap.data === null) fs.rmSync(snap.file, { force: true });
  else jsonfile.write(snap.file, snap.data, snap.mode);
}

async function rollback(undo, err) {
  const failed = [];
  for (const step of undo.reverse()) {
    try {
      await step();
    } catch (e) {
      failed.push(e.message);
    }
  }
  const msg = failed.length
    ? `${err.message} Undoing it failed too (${failed.join('; ')}); check ${paths.shortPath(profiles.baseDir())} and run cchost doctor.`
    : `${err.message} Nothing was changed: every step was undone.`;
  throw Object.assign(errors.refused(msg), { rolledBack: !failed.length });
}

function renameFolder(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    const busy = err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES';
    throw errors.refused(busy
      ? `Could not rename ${paths.shortPath(from)}: something has a file in it open (${err.code}). Close it and try again.`
      : `Could not rename ${paths.shortPath(from)}: ${err.message}`);
  }
}

function updateRegistry(info) {
  const { oldName, newName, kind } = info;
  if (kind === 'alias') profiles.setAlias(newName);
  pinsLib.renameProfilePins(oldName, newName);
  if (kind === 'folder') {
    const rest = readRenames().filter((r) => r.from !== newName && r.from !== oldName);
    rest.push({ from: oldName, to: newName, at: new Date().toISOString() });
    profiles.setRegistryKey('renamed', rest.slice(-KEEP_RENAMES));
  }
}

async function run(info, { live }) {
  const { oldName, newName, kind, oldDir, newDir } = info;
  const tx = backupLib.begin(`rename-${oldName}-${newName}`);
  const undo = [];
  let snap = null;
  try {
    if (info.store) {
      const { from, to } = info.store;
      snap = await from.read();
      if (!snap.exists) throw errors.refused(`The login of "${oldName}" disappeared while cchost was working.`);
      to.check(snap.secret, snap.account);
      // Never delete the copy while the old item is gone.
      undo.push(async () => {
        if (!(await from.find()).exists) throw errors.refused(`the login is now only in the Keychain item for ${paths.shortPath(newDir)}; it was kept`);
        await to.remove(snap.account);
      });
      await to.write(snap.secret, snap.account);
    }
    if (kind === 'folder') {
      const s = await live(oldDir);
      if (s.length) throw errors.refused(`Claude started on "${oldName}" (pid ${s.map((x) => x.pid).join(', ')}); quit it first.`);
      renameFolder(oldDir, newDir);
      undo.push(() => renameFolder(newDir, oldDir));
      for (const p of info.plugins) {
        const file = path.join(newDir, 'plugins', p.name);
        const before = snapshotFile(file);
        tx.touch(file);
        undo.push(() => putBack(before));
        jsonfile.patchJson(file, (data) => {
          let next = data;
          for (const [from, to] of info.pairs) next = rewritePaths(next, from, to).value;
          return next;
        });
      }
    }
    const reg = snapshotFile(path.join(profiles.baseDir(), '.cchost.json'));
    if (reg.data !== null) tx.touch(reg.file);
    undo.push(() => putBack(reg));
    updateRegistry(info);
    // Only the records this rename changed are put back.
    const changed = [];
    undo.push(() => changed.forEach(putBack));
    renameIndexAccount(oldName, newName, changed);
    if (info.store) {
      const { from } = info.store;
      const now = await from.read();
      if (now.exists !== snap.exists || now.secret !== snap.secret) {
        throw errors.refused(`The login of "${oldName}" changed while cchost was working (Claude refreshed it?).`);
      }
      // Put back first if the delete went through but reported a failure;
      // otherwise the undo below would delete the only copy.
      undo.push(async () => {
        if (!(await from.find()).exists) await from.write(snap.secret, snap.account);
      });
      await from.remove(snap.account);
      if ((await from.find()).exists) throw errors.refused(`The old Keychain login of "${oldName}" could not be deleted.`);
    }
  } catch (err) {
    await rollback(undo, err);
  }
  return tx.done();
}

// Renames for real. Throws (after rolling back) on any failure.
async function apply(oldName, newName, opts = {}) {
  const { live = liveOn } = opts;
  return lock.withStateLockAsync(async () => {
    const info = await inspect(oldName, newName, opts);
    if (info.problems.length) throw errors.refused(info.problems.join('\n'));
    const lines = describe(info, true);
    const later = hints(info);
    const id = await run(info, { live });
    if (info.kind === 'folder' && fs.existsSync(info.oldDir)) {
      lines.push(line('warn', `${paths.shortPath(info.oldDir)} was created again right away: something started Claude with the old path`, 'old path'));
    }
    lines.push(...later);
    if (id) lines.push(line('info', `files changed are saved in backup ${id}`, 'backup'));
    lines.push(line('info', `undo: cchost rename ${newName} ${oldName}`, 'undo'));
    return lines;
  });
}

module.exports = { preview, apply, rewritePaths, rcMentions, renameIndexAccount, reappeared, forgetRename };
