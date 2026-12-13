'use strict';

// Claude Code's settings files as cchost knows them: the pool and every
// profile's own settings.json and settings.local.json. One bad value of a
// known enum makes Claude ignore the whole file, permissions.deny included.

const fs = require('fs');
const path = require('path');

const profiles = require('./profiles');
const paths = require('./paths');
const backup = require('./backup');
const jsonfile = require('./jsonfile');

const SKILL_OVERRIDE_VALUES = ['on', 'name-only', 'user-invocable-only', 'off'];

// Why Claude would reject this settings object, or null.
function problem(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'not a JSON object';
  const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const so = data.skillOverrides;
  if (so !== undefined) {
    if (!isObj(so)) return 'skillOverrides must be an object of skill folder names';
    for (const [name, v] of Object.entries(so)) {
      if (!SKILL_OVERRIDE_VALUES.includes(v)) {
        return `skillOverrides "${name}" is ${JSON.stringify(v)} (allowed: ${SKILL_OVERRIDE_VALUES.join(', ')})`;
      }
    }
  }
  const ep = data.enabledPlugins;
  if (ep === undefined) return null;
  if (!isObj(ep)) return 'enabledPlugins must be an object';
  for (const [id, v] of Object.entries(ep)) {
    if (typeof v !== 'boolean' && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) {
      return `enabledPlugins "${id}" is ${JSON.stringify(v)} (allowed: true, false)`;
    }
  }
  return null;
}

// Missing files count by path; a link to nothing is skipped.
function identity(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    return `${st.dev}:${st.ino}`;
  } catch {
    try {
      if (fs.lstatSync(file).isSymbolicLink()) return null;
    } catch { /* missing */ }
    return paths.keyOf(file);
  }
}

function distinct(files) {
  const seen = new Set();
  const out = [];
  for (const file of files) {
    const id = identity(file);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ file, label: paths.shortPath(file) });
  }
  return out;
}

function configDirs() {
  const dirs = [];
  if (fs.existsSync(profiles.defaultClaudeDir())) dirs.push(profiles.defaultClaudeDir());
  for (const p of profiles.listProfiles()) if (!p.alias) dirs.push(p.dir);
  return dirs;
}

// Every existing settings file, once each.
function knownFiles() {
  const files = configDirs().flatMap((d) => ['settings.json', 'settings.local.json'].map((n) => path.join(d, n)));
  return distinct(files.filter((f) => fs.existsSync(f)));
}

// Text of a settings file. Anything but a plain file (a FIFO, a device, a
// folder) throws code ENOTFILE: reading one could hang. Opened non-blocking
// and checked on the open handle, so a swap after the check can't sneak in.
// maxBytes: a larger file throws code EFBIG.
function readPlain(file, maxBytes = Infinity) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  try {
    const st = fs.fstatSync(fd);
    const fail = (code, message) => Object.assign(new Error(message), { code });
    if (!st.isFile()) throw fail('ENOTFILE', 'not a plain file');
    if (st.size > maxBytes) throw fail('EFBIG', 'too large');
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function read(file) {
  let raw = '';
  try {
    raw = readPlain(file);
  } catch (err) {
    if (err.code === 'ENOENT') return { data: {} };
    return { error: err.code === 'ENOTFILE' || err.code === 'EISDIR' ? 'not a plain file' : `unreadable (${err.code || err.message})` };
  } finally {
    jsonfile.noteRead(file, raw);
  }
  try {
    return { data: raw.trim() ? JSON.parse(raw) : {} };
  } catch {
    return { error: 'not valid JSON' };
  }
}

const autoupdateOff = (data) => Boolean(data && data.env && ['1', 'true'].includes(String(data.env.DISABLE_AUTOUPDATER)));

// The settings.json each profile's Claude reads: the pool (created if need
// be) and private ones that exist. A profile kept without one is left so.
// outside: it resolves outside ~/.claude* (dotfiles, nix), so cchost won't write it.
// invalid: not a JSON object, so cchost won't write it either.
function selfUpdateTargets() {
  const pool = path.join(profiles.defaultClaudeDir(), 'settings.json');
  const files = configDirs().map((d) => path.join(d, 'settings.json'));
  return distinct(files.filter((f) => f === pool || fs.existsSync(f)))
    .map((t) => {
      const { data, error } = read(t.file);
      // Valid JSON that isn't an object ([] / null) can't be patched either.
      const invalid = Boolean(error) || !data || typeof data !== 'object' || Array.isArray(data);
      return { ...t, off: !invalid && autoupdateOff(data), invalid, outside: !backup.writable(t.file) };
    });
}

module.exports = { SKILL_OVERRIDE_VALUES, problem, knownFiles, readPlain, read, selfUpdateTargets };
