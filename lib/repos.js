'use strict';

// Every folder Claude Code has been used in, across profiles, and how its
// skills and plugins resolve there. Reads files only: no git, no writes.
// Claude keys projects by realpath. In a worktree or a repo's subfolder it
// reads the folder's own settings files plus the main checkout's (or git
// root's) settings.local.json, which wins. Home's .claude is the user-level
// config, so read-only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const profiles = require('./profiles');
const paths = require('./paths');
const pins = require('./pins');
const errors = require('./errors');
const { SKILL_OVERRIDE_VALUES, problem, readPlain } = require('./settings');

const MAX_BYTES = 1024 * 1024;
const HEAD_BYTES = 16384;
const DESC_MAX = 200;
const LEVELS = ['user', 'project', 'own', 'local'];
const TEMP_ROOTS = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];

const repoId = (real) => crypto.createHash('sha256').update(real).digest('hex').slice(0, 16);
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// The default account and every profile.
function accounts() {
  const out = profiles.listProfiles().filter((p) => !p.alias).map((p) => ({ name: p.name, dir: p.dir, claudeJson: p.claudeJson }));
  out.push({ name: profiles.getAlias() || 'default', dir: profiles.defaultClaudeDir(), claudeJson: profiles.defaultClaudeJson() });
  return out;
}

// { exists, data, error }: data is null when Claude would ignore the file.
function readSettings(file) {
  let raw;
  try {
    raw = readPlain(file, MAX_BYTES);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return { exists: false, data: {}, error: null };
    if (err.code === 'ENOTFILE' || err.code === 'EISDIR') return { exists: true, data: null, error: 'not a plain file' };
    if (err.code === 'EFBIG') return { exists: true, data: null, error: 'Claude ignores this whole file: over 1 MiB' };
    return { exists: true, data: null, error: `unreadable (${err.code || err.message})` };
  }
  let data = {};
  try {
    if (raw.trim()) data = JSON.parse(raw);
  } catch {
    return { exists: true, data: null, error: 'Claude ignores this whole file: not valid JSON' };
  }
  const why = problem(data);
  return why ? { exists: true, data: null, error: `Claude ignores this whole file: ${why}` } : { exists: true, data, error: null };
}

function readHead(file) {
  let fd;
  try {
    if (!fs.statSync(file).isFile()) return null;
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// name and description from a SKILL.md's frontmatter; null if there is none.
function frontmatter(file) {
  const text = readHead(file);
  if (text === null) return null;
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out = { name: '', description: '' };
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  lines.forEach((line, i) => {
    const kv = /^(name|description):\s*(.*)$/.exec(line);
    if (!kv) return;
    let v = kv[2].trim();
    if (/^[>|][-+]?$/.test(v)) {
      const more = [];
      for (let j = i + 1; j < lines.length && /^\s+\S|^\s*$/.test(lines[j]); j++) more.push(lines[j].trim());
      v = more.join(' ').trim();
    }
    out[kv[1]] = v.replace(/^(["'])(.*)\1$/, '$2');
  });
  out.description = out.description.slice(0, DESC_MAX);
  return out;
}

// Skill folders under dir, keyed by folder name (what skillOverrides matches).
function readSkills(dir, scope) {
  let names;
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const p = path.join(dir, name);
    if (!isDir(p)) {
      if (isLink(p) && !fs.existsSync(p)) out.push({ key: name, label: name, description: '', scope, broken: true });
      continue;
    }
    const fm = frontmatter(path.join(p, 'SKILL.md'));
    if (fm) out.push({ key: name, label: fm.name || name, description: fm.description, scope });
  }
  return out;
}

// Main checkout of a worktree, from its .git file. The worktree's admin folder
// must point back, so a stray .git file can't claim another repo.
function worktreeMain(dir) {
  const dotGit = path.join(dir, '.git');
  try {
    if (!fs.lstatSync(dotGit).isFile()) return null;
  } catch {
    return null;
  }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(readHead(dotGit) || '');
  if (!m) return null;
  const admin = path.resolve(dir, m[1]).replace(/[\\/]+$/, '');
  const wm = /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(admin);
  if (!wm) return null;
  const back = (readHead(path.join(admin, 'gitdir')) || '').trim();
  if (!back || paths.keyOf(paths.realpath(path.dirname(back))) !== paths.keyOf(dir)) return null;
  const main = paths.realpath(wm[1]);
  return isDir(path.join(main, '.git')) ? main : null;
}

function isTemp(real) {
  const roots = [...TEMP_ROOTS, paths.realpath(os.tmpdir())];
  return roots.some((r) => paths.isUnder(real, r)) && !paths.isUnder(real, paths.realpath(os.homedir()));
}

// The nearest folder with a .git, from dir up; never home or above it.
function gitRoot(dir) {
  for (let d = dir; !pins.isRootLike(d); d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
  }
  return null;
}

function classify(real) {
  if (!isDir(real)) return { kind: 'missing', readOnly: 'This folder no longer exists.' };
  if (pins.isRootLike(real)) {
    return { kind: 'home', readOnly: 'Home folder: its .claude/settings.local.json is your user settings for every folder.' };
  }
  if (isTemp(real)) return { kind: 'temp' };
  const top = gitRoot(real);
  const wtMain = top && worktreeMain(top);
  const main = wtMain || top;
  if (!main || main === real) return { kind: top && isDir(path.join(top, '.git')) ? 'repo' : 'folder' };
  const kind = wtMain ? 'worktree' : 'subfolder';
  if (pins.isRootLike(main)) return { kind, main, readOnly: 'Its main checkout is your home folder, whose .claude/settings.local.json is your user settings.' };
  if (isTemp(main)) return { kind, main, readOnly: 'Its main checkout is a temporary folder; cchost does not change it.' };
  return { kind, main };
}

// Project skill folders: the folder's own .claude/skills up to its checkout's
// top; a worktree with none uses its main checkout's.
function skillDirs(repo) {
  const dirs = [];
  for (let d = repo.path; ; d = path.dirname(d)) {
    dirs.push(path.join(d, '.claude', 'skills'));
    if (repo.main === repo.path || d === repo.main || fs.existsSync(path.join(d, '.git')) || pins.isRootLike(path.dirname(d))) break;
  }
  const found = dirs.filter(isDir);
  return found.length || repo.kind !== 'worktree' ? found : [path.join(repo.main, '.claude', 'skills')];
}

const localFile = (repo) => path.join(repo.main, '.claude', 'settings.local.json');

function build(real, seen) {
  const c = classify(real);
  const main = c.main || real;
  const local = readSettings(path.join(main, '.claude', 'settings.local.json'));
  const d = local.data || {};
  const uses = seen ? [...seen.profiles] : [];
  const last = uses.reduce((a, [profile, at]) => (at > a.at ? { profile, at } : a), { profile: null, at: seen ? seen.at : 0 });
  return {
    id: repoId(real),
    path: real,
    display: paths.shortPath(real),
    kind: c.kind,
    readOnly: c.readOnly || null,
    main,
    mainId: repoId(main),
    worktrees: [],
    profiles: uses.map(([p]) => p).sort(),
    lastUsed: last.at ? { profile: last.profile, at: new Date(last.at).toISOString() } : null,
    hasLocalSettings: local.exists,
    overrides: local.data ? Object.keys(isObj(d.skillOverrides) ? d.skillOverrides : {}).length + Object.keys(isObj(d.enabledPlugins) ? d.enabledPlugins : {}).length : null,
    invalidLocal: local.error,
    spellings: seen ? [...seen.spellings] : [real],
  };
}

// Newest session transcript's cwd for projects/ folders no known path names.
function sessionFolders(accts, known, add) {
  const find = require('./find');
  const encoded = new Set([...known].map(find.encode));
  const done = new Set();
  for (const a of accts) {
    const dir = path.join(a.dir, 'projects');
    const real = paths.realpath(dir);
    if (done.has(real)) continue;
    done.add(real);
    const owner = a.dir !== profiles.defaultClaudeDir() && !isLink(dir) ? a.name : null;
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch { /* no projects */ }
    for (const name of names) {
      if (encoded.has(name)) continue;
      let newest = null;
      try {
        for (const f of fs.readdirSync(path.join(dir, name))) {
          if (!f.endsWith('.jsonl')) continue;
          const mtime = fs.statSync(path.join(dir, name, f)).mtimeMs;
          if (!newest || mtime > newest.mtime) newest = { file: path.join(dir, name, f), mtime };
        }
      } catch { /* unreadable */ }
      const cwd = newest && find.headCwd(newest.file);
      if (cwd) add(cwd, owner, Math.floor(newest.mtime));
    }
  }
}

// Every folder, sorted by last use. No live sessions: see discover().
function scan() {
  const accts = accounts();
  const map = new Map();
  const known = new Set();
  const add = (p, profile, at = 0) => {
    if (typeof p !== 'string' || !path.isAbsolute(p)) return;
    known.add(p);
    const real = paths.realpath(p);
    const k = paths.keyOf(real);
    let e = map.get(k);
    if (!e) map.set(k, (e = { real, spellings: new Set(), profiles: new Map(), at: 0 }));
    e.spellings.add(p);
    if (profile) e.profiles.set(profile, Math.max(e.profiles.get(profile) || 0, at));
    else e.at = Math.max(e.at, at);
  };
  for (const a of accts) {
    const data = profiles.readJsonObject(a.claudeJson);
    if (data && isObj(data.projects)) for (const p of Object.keys(data.projects)) add(p, a.name);
    let raw = '';
    try {
      raw = fs.readFileSync(path.join(a.dir, 'history.jsonl'), 'utf8');
    } catch { /* no history */ }
    for (const line of raw.split('\n')) {
      if (!line.includes('"project"')) continue;
      try {
        const o = JSON.parse(line);
        if (o && typeof o.project === 'string') add(o.project, a.name, Number(o.timestamp) || 0);
      } catch { /* partial line */ }
    }
  }
  sessionFolders(accts, known, add);

  const list = [...map.values()].map((e) => build(e.real, e));
  const byId = new Map(list.map((r) => [r.id, r]));
  for (const r of list.filter((x) => x.main !== x.path)) {
    if (!byId.has(r.mainId)) {
      const m = build(r.main, null);
      list.push(m);
      byId.set(m.id, m);
    }
    if (r.kind === 'worktree') byId.get(r.mainId).worktrees.push({ id: r.id, path: r.path });
  }
  const at = (r) => (r.lastUsed ? Date.parse(r.lastUsed.at) : 0);
  return list.sort((a, b) => at(b) - at(a) || a.path.localeCompare(b.path));
}

// scan() plus live Claude sessions in each folder or its worktrees.
async function discover({ live = () => require('./sessions').allSessions() } = {}) {
  const list = scan();
  let running = [];
  try {
    running = (await live()).filter((s) => s && typeof s.cwd === 'string');
  } catch { /* best-effort */ }
  for (const r of list) {
    const roots = [r.path, ...r.worktrees.map((w) => w.path)];
    r.sessions = running.filter((s) => roots.some((p) => paths.isUnderReal(s.cwd, p))).map((s) => ({ pid: s.pid, profile: s.profile, cwd: s.cwd }));
  }
  return list;
}

// A discovered folder by id or path; an existing folder nobody used yet is
// classified on the spot.
function findRepo(ref) {
  const list = scan();
  const hit = list.find((r) => r.id === ref);
  if (hit) return hit;
  if (typeof ref !== 'string' || /^[0-9a-f]{16}$/.test(ref)) return null;
  const real = paths.realpath(path.resolve(ref.replace(/^~(?=$|[\\/])/, os.homedir())));
  return list.find((r) => paths.keyOf(r.path) === paths.keyOf(real)) || (isDir(real) ? build(real, null) : null);
}

function account(name, repo) {
  const accts = accounts();
  if (name) {
    const a = accts.find((x) => x.name === name || (name === 'default' && x.dir === profiles.defaultClaudeDir()));
    if (!a) throw errors.notFound(`Profile "${name}" does not exist.`);
    return a;
  }
  const last = repo.lastUsed && accts.find((x) => x.name === repo.lastUsed.profile);
  return last || accts[accts.length - 1];
}

function installs(a) {
  const data = profiles.readJsonObject(path.join(a.dir, 'plugins', 'installed_plugins.json'));
  return data && isObj(data.plugins) ? data.plugins : {};
}

// A user install applies everywhere; a local or project one only to its folder.
function applying(entries, repo) {
  if (!Array.isArray(entries)) return null;
  const here = [repo.path, repo.main].map(paths.keyOf);
  return entries.find((e) => isObj(e) && (!['local', 'project'].includes(e.scope)
    || (typeof e.projectPath === 'string' && here.includes(paths.keyOf(paths.realpath(e.projectPath)))))) || null;
}

function readPlugins(repo, acct) {
  const all = accounts().map((a) => ({ a, plugins: installs(a) }));
  const ids = new Set(all.flatMap(({ plugins }) => Object.keys(plugins).filter((pid) => applying(plugins[pid], repo))));
  const mine = all.find((x) => x.a.dir === acct.dir).plugins;
  return [...ids].sort().map((pid) => {
    const at = pid.lastIndexOf('@');
    const entry = applying(mine[pid], repo);
    let skills = [];
    if (entry && typeof entry.installPath === 'string' && path.isAbsolute(entry.installPath)) {
      const manifest = profiles.readJsonObject(path.join(entry.installPath, '.claude-plugin', 'plugin.json'));
      const prefix = manifest && typeof manifest.name === 'string' ? manifest.name : pid.slice(0, at);
      skills = readSkills(path.join(entry.installPath, 'skills'), 'plugin').map((s) => ({ ...s, key: `${prefix}:${s.key}`, plugin: pid }));
    }
    return {
      id: pid,
      name: at > 0 ? pid.slice(0, at) : pid,
      marketplace: at > 0 ? pid.slice(at + 1) : '',
      installed: Boolean(entry),
      version: entry && typeof entry.version === 'string' ? entry.version : null,
      installedIn: all.filter(({ plugins }) => applying(plugins[pid], repo)).map(({ a }) => a.name),
      skills,
    };
  });
}

function load(ref, profile) {
  const repo = findRepo(ref);
  if (!repo) throw errors.notFound(`No folder "${ref}" found. See: cchost repos`);
  const acct = account(profile, repo);
  const userDir = path.join(acct.dir, 'skills');
  const userKey = paths.keyOf(paths.realpath(userDir));
  const plugins = readPlugins(repo, acct);
  const project = [];
  for (const dir of skillDirs(repo)) {
    if (paths.keyOf(paths.realpath(dir)) === userKey) continue;
    for (const s of readSkills(dir, 'project')) if (!project.some((p) => p.key === s.key)) project.push(s);
  }
  const skills = [...readSkills(userDir, 'user'), ...project, ...plugins.flatMap((p) => p.skills)];
  return { repo, acct, skills, plugins: plugins.map((p) => ({ ...p, skills: p.skills.map((s) => s.key) })) };
}

// Skills (user, project, plugin) and plugins Claude would load in this folder
// under this profile (default: whoever used it last).
function inventory(ref, profile) {
  const { repo, acct, skills, plugins } = load(ref, profile);
  return { repo, profile: acct.name, skills, plugins };
}

// Values per level from the settings layers, the winner and where it came
// from. A layer whose data is null is ignored, as Claude ignores it.
function pick(layers, key, name, valid) {
  const values = {};
  let effective;
  let source = 'default';
  for (const lv of LEVELS) {
    const obj = layers[lv] && layers[lv].data && layers[lv].data[key];
    if (!isObj(obj) || !Object.prototype.hasOwnProperty.call(obj, name) || !valid(obj[name])) continue;
    values[lv] = obj[name];
    effective = obj[name];
    source = lv;
  }
  return { values, effective, source };
}

// Pure: layers { user, project, local } of { data, error }, the inventory's
// skills and plugins, and why the folder is read-only (if it is).
function computeEffective({ layers, skills, plugins, readOnly = null }) {
  const localError = layers.local && layers.local.error;
  const lockAll = readOnly || (localError ? `${localError}. Fix it before changing anything here.` : null);
  const lock = (reason) => (reason ? { locked: true, reason } : { locked: false, reason: null });
  // enabledPlugins also takes a list of strings; Claude counts it as on.
  const isPluginValue = (v) => typeof v === 'boolean' || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
  const isSkillValue = (v) => SKILL_OVERRIDE_VALUES.includes(v);

  const pluginRows = plugins.map((p) => {
    const r = pick(layers, 'enabledPlugins', p.id, isPluginValue);
    return { ...p, ...r, effective: p.installed ? r.effective === true || Array.isArray(r.effective) : null, ...lock(lockAll) };
  });
  const byPlugin = new Map(pluginRows.map((p) => [p.id, p]));
  const keys = new Set(skills.filter((s) => s.scope !== 'plugin').map((s) => s.key));
  const others = new Set();
  for (const lv of LEVELS) {
    const so = layers[lv] && layers[lv].data && layers[lv].data.skillOverrides;
    if (isObj(so)) for (const k of Object.keys(so)) if (!keys.has(k)) others.add(k);
  }
  const all = [...skills, ...[...others].sort().map((key) => ({ key, label: key, description: '', scope: 'other' }))];
  const skillRows = all.map((s) => {
    if (s.scope === 'plugin') {
      const p = byPlugin.get(s.plugin);
      return {
        ...s,
        values: {},
        effective: p && p.effective ? 'on' : 'off',
        source: p ? p.source : 'default',
        ...lock(`Controlled by plugin ${s.plugin}: skillOverrides has no effect on plugin skills.`),
      };
    }
    const r = pick(layers, 'skillOverrides', s.key, isSkillValue);
    return { ...s, ...r, effective: r.effective || 'on', ...lock(lockAll) };
  });
  return { skills: skillRows, plugins: pluginRows };
}

const accountNames = () => accounts().map((a) => a.name);

// Settings files for this folder and profile: the project file is the
// folder's own (skipped when it is the user file, at home); own is the
// folder's settings.local.json when the main checkout's is another file.
function layerFiles(repo, acct) {
  const user = path.join(acct.dir, 'settings.json');
  const project = path.join(repo.path, '.claude', 'settings.json');
  const same = paths.keyOf(paths.realpath(user)) === paths.keyOf(paths.realpath(project));
  const own = repo.main === repo.path ? null : path.join(repo.path, '.claude', 'settings.local.json');
  return { user, project: same ? null : project, own, local: localFile(repo) };
}

// inventory() plus each skill's and plugin's value at every level, the
// effective value, its source, and whether cchost may change it here.
function effective(ref, profile) {
  const { repo, acct, skills, plugins } = load(ref, profile);
  const files = layerFiles(repo, acct);
  const layers = {};
  const fileInfo = {};
  for (const lv of LEVELS) {
    layers[lv] = files[lv] ? readSettings(files[lv]) : { exists: false, data: {}, error: null };
    fileInfo[lv] = { path: files[lv], exists: layers[lv].exists, error: layers[lv].error };
  }
  return {
    repo,
    profile: acct.name,
    files: fileInfo,
    ...computeEffective({ layers, skills, plugins, readOnly: repo.readOnly }),
  };
}

module.exports = { discover, scan, findRepo, inventory, effective, computeEffective, repoId, accountNames };
