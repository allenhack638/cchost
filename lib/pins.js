'use strict';

// Folder → profile pins. The registry (~/.claude-profiles/.cchost.json) is the source of truth;
// a folder's `.cchost` file only narrows `find` and picks no account until confirmed once.

const fs = require('fs');
const os = require('os');
const path = require('path');

const profiles = require('./profiles');
const { realpath, keyOf, isUnder, shortPath } = require('./paths');
const errors = require('./errors');
const { withStateLock } = require('./lock');

const FILE = '.cchost';

function readPins() {
  const pins = profiles.readRegistry().pins;
  if (!pins || typeof pins !== 'object' || Array.isArray(pins)) return {};
  const out = {};
  for (const [dir, profile] of Object.entries(pins)) {
    if (typeof profile !== 'string' || !path.isAbsolute(dir)) continue;
    try {
      profiles.validateProfileName(profile);
    } catch {
      continue;
    }
    out[dir] = profile;
  }
  return out;
}

function ignoredFiles() {
  const list = profiles.readRegistry().ignoredPinFiles;
  return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : [];
}

// edit(pins, ignored) gets both lists re-read under the state lock, so a pin
// another process just set survives; it returns the new ignored list.
function editPins(edit) {
  withStateLock(() => {
    const pins = readPins();
    const ignored = edit(pins, ignoredFiles());
    profiles.setRegistryKey('pins', Object.keys(pins).length ? pins : undefined);
    profiles.setRegistryKey('ignoredPinFiles', ignored.length ? ignored : undefined);
  });
}

function findPin(dir) {
  const k = keyOf(dir);
  for (const [p, profile] of Object.entries(readPins())) {
    if (keyOf(p) === k) return { dir: p, profile };
  }
  return null;
}

function readPinFile(dir) {
  const file = path.join(dir, FILE);
  let raw;
  try {
    if (!fs.statSync(file).isFile()) return null;
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (lines.length === 0) return null;
  if (lines.length > 1) return { file, profile: null, error: `${FILE} must hold exactly one profile name` };
  try {
    profiles.validateProfileName(lines[0]);
  } catch (err) {
    return { file, profile: null, error: `${FILE}: ${err.message}` };
  }
  return { file, profile: lines[0], error: null };
}

function ancestors(start) {
  const out = [];
  let cur = realpath(start);
  for (;;) {
    out.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return out;
}

// The deepest pin or suggestion at or above `cwd`. A registry pin beats a
// file in the same folder. Suggestions the person declined are skipped.
function resolve(cwd = process.cwd()) {
  const ignored = new Set(ignoredFiles().map(keyOf));
  for (const dir of ancestors(cwd)) {
    const pin = findPin(dir);
    if (pin) return { kind: 'pin', dir, profile: pin.profile, confirmed: true };
    const sug = readPinFile(dir);
    if (!sug || ignored.has(keyOf(dir))) continue;
    if (!sug.profile) return { kind: 'file', dir, profile: null, confirmed: false, error: sug.error, file: sug.file };
    return { kind: 'file', dir, profile: sug.profile, confirmed: false, file: sug.file };
  }
  return null;
}

function profileExists(name) {
  return fs.existsSync(profiles.profileDir(name)) || profiles.isAlias(name);
}

function pin(profile, dir, { dryRun = false } = {}) {
  if (typeof profile !== 'string') throw errors.usage('profile is required');
  profiles.validateProfileName(profile);
  if (!profileExists(profile)) throw errors.refused(`Profile "${profile}" does not exist. Create it with: cchost add ${profile}`);
  const target = realpath(dir || process.cwd());
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw errors.usage(`${target} is not a folder`);
  if (isRootLike(target)) throw errors.refused(`Refusing to pin ${shortPath(target)}: pin a project folder, not your home or a filesystem root.`);
  const existing = findPin(target);
  if (existing && existing.profile === profile) return { changed: false, dir: target, profile };
  if (!dryRun) {
    editPins((pins, ignored) => {
      for (const p of Object.keys(pins)) if (keyOf(p) === keyOf(target)) delete pins[p];
      pins[target] = profile;
      return ignored.filter((p) => keyOf(p) !== keyOf(target));
    });
  }
  return { changed: true, dir: target, profile, previous: existing ? existing.profile : null };
}

function unpin(dir, { dryRun = false } = {}) {
  const target = realpath(dir || process.cwd());
  const existing = findPin(target);
  if (!existing) return { changed: false, dir: target, profile: null };
  if (!dryRun) {
    editPins((pins, ignored) => {
      delete pins[existing.dir];
      return ignored;
    });
  }
  return { changed: true, dir: existing.dir, profile: existing.profile };
}

function ignoreFile(dir) {
  const target = realpath(dir);
  if (ignoredFiles().some((p) => keyOf(p) === keyOf(target))) return;
  editPins((pins, ignored) => (ignored.some((p) => keyOf(p) === keyOf(target)) ? ignored : [...ignored, target]));
}

function removeProfilePins(profile, { dryRun = false } = {}) {
  const pins = readPins();
  const gone = Object.entries(pins).filter(([, p]) => p === profile).map(([d]) => d);
  if (gone.length && !dryRun) {
    editPins((fresh, ignored) => {
      for (const [d, p] of Object.entries(fresh)) if (p === profile) delete fresh[d];
      return ignored;
    });
  }
  return gone;
}

// Points every pin of `from` at `to`; returns the pinned folders.
function renameProfilePins(from, to) {
  const moved = Object.entries(readPins()).filter(([, p]) => p === from).map(([d]) => d);
  if (moved.length) {
    editPins((fresh, ignored) => {
      for (const [d, p] of Object.entries(fresh)) if (p === from) fresh[d] = to;
      return ignored;
    });
  }
  return moved;
}

function list() {
  return Object.entries(readPins())
    .map(([dir, profile]) => ({ dir, profile, exists: fs.existsSync(dir), profileExists: profileExists(profile) }))
    .sort((a, b) => a.dir.localeCompare(b.dir));
}

function isRootLike(dir) {
  const home = realpath(os.homedir());
  const d = realpath(dir);
  return path.dirname(d) === d || isUnder(home, d);
}

// What `find` may see from `cwd`: a subtree and its allowed accounts. Pins bound both, a plain
// project folder only the folder; home, its ancestors and filesystem roots have no scope.
function scope(cwd = process.cwd()) {
  const hit = resolve(cwd);
  if (hit) {
    return {
      root: hit.dir,
      profiles: hit.profile ? [hit.profile] : [],
      source: hit.kind === 'pin' ? 'pin' : 'file',
      confirmed: hit.confirmed,
    };
  }
  const dir = realpath(cwd);
  if (isRootLike(dir)) {
    throw errors.refused(`No search scope in ${shortPath(dir)}: run it inside a project folder, or use --global (terminal only) or --project=PATH with --global.`);
  }
  return { root: dir, profiles: null, source: 'cwd', confirmed: true };
}

module.exports = {
  FILE,
  resolve,
  pin,
  unpin,
  ignoreFile,
  removeProfilePins,
  renameProfilePins,
  list,
  scope,
  isRootLike,
};
