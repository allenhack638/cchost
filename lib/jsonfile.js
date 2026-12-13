'use strict';

// Compare-and-swap JSON edits. The file is hashed when read and again right
// before the write; if someone else (often Claude itself) changed it in
// between, the edit is redone on the new content, up to 3 times.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

const errors = require('./errors');

const TRIES = 3;

const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');
// A preview records { realPath: hash } of the JSON it read; the apply hands
// them back and every patchJson on one of those files must still match.
const scope = new AsyncLocalStorage();

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

// sha256 of what a preview saw; a missing file hashes like an empty one.
const fileHash = (file) => hash(readText(file));

function canonical(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
    } catch {
      return path.resolve(file);
    }
  }
}

// A shared file is a symlink into the pool: edit what it points at. A link to
// nothing is refused, or the write would replace the link with a plain file.
function realFile(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    let link = false;
    try {
      link = fs.lstatSync(file).isSymbolicLink();
    } catch { /* missing: a new file */ }
    if (link) throw errors.refused(`${file} is a link to a file that does not exist; not changing it.`);
    return file;
  }
}

function parse(file, raw) {
  if (!raw.trim()) return {};
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw errors.refused(`${file} is not valid JSON; not changing it.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw errors.refused(`${file} does not hold a JSON object; not changing it.`);
  }
  return data;
}

// {} for a missing or empty file. track: false for a file the action only
// reads (a copy's source), so a rewrite of it doesn't make the preview stale.
// Records what a preview saw so apply can refuse if the file changed since.
function noteRead(file, raw) {
  const store = scope.getStore();
  if (store && store.seen) store.seen[canonical(file)] = hash(raw);
}

function readJson(file, { track = true } = {}) {
  const raw = readText(file);
  if (track) noteRead(file, raw);
  return parse(file, raw);
}

async function recordReads(fn) {
  const seen = {};
  const result = await scope.run({ seen }, fn);
  return { result, expect: seen };
}

function validExpect(expect) {
  if (expect === undefined) return {};
  const ok = expect && typeof expect === 'object' && !Array.isArray(expect)
    && Object.entries(expect).every(([k, v]) => path.isAbsolute(k) && /^[0-9a-f]{64}$/.test(v));
  if (!ok) throw errors.usage('expect must map absolute paths to sha256 hashes.');
  return expect;
}

// Fails before anything is written if a previewed file changed since. The
// paths come from the browser, so only plain files are read.
function checkExpect(expect) {
  for (const [file, want] of Object.entries(validExpect(expect))) {
    let st = null;
    try {
      st = fs.statSync(file);
    } catch { /* missing hashes like empty */ }
    if ((st && !st.isFile()) || fileHash(file) !== want) {
      throw errors.conflict(`${file} changed since the preview. Preview again.`);
    }
  }
}

const withExpect = (expect, fn) => scope.run({ expect: { ...validExpect(expect) } }, fn);

function format(raw, data) {
  const lead = /\n([ \t]+)\S/.exec(raw);
  const minified = !lead && !raw.includes('\n') && raw.trim().length > 2;
  const indent = lead ? lead[1] : minified ? 0 : 2;
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const trailing = !raw || /\n$/.test(raw);
  const body = JSON.stringify(data, null, indent).replace(/\n/g, eol);
  return trailing ? body + eol : body;
}

function write(file, text, force) {
  let st = null;
  try {
    st = fs.statSync(file);
  } catch { /* new file */ }
  // A hard link is shared with another path (Windows shares files this way);
  // a rename would split them apart.
  if (st && st.nlink > 1) {
    fs.writeFileSync(file, text);
    if (force !== undefined) fs.chmodSync(file, force);
    return;
  }
  const mode = force !== undefined ? force : st ? st.mode & 0o777 : 0o600;
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.cchost-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, text, { mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// mutate(data) edits in place or returns the new object. expect: the hash of
// the content a preview was built from; anything else is a conflict. mode:
// set this mode instead of keeping the file's own (files holding secrets).
function patchJson(file, mutate, { expect, mode } = {}) {
  const real = realFile(file);
  const store = scope.getStore();
  const key = canonical(real);
  if (expect === undefined && store && store.expect) expect = store.expect[key];
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const raw = readText(real);
    const before = hash(raw);
    if (expect !== undefined && before !== expect) {
      throw errors.conflict(`${file} changed since the preview. Preview again.`);
    }
    const data = parse(file, raw);
    const next = mutate(data) || data;
    const text = format(raw, next);
    if (hash(readText(real)) !== before) continue;
    write(real, text, mode);
    if (readText(real) !== text) {
      throw Object.assign(errors.conflict(`${file} was changed by something else right after cchost wrote it. Check it and try again.`), { written: true });
    }
    // A later write in the same apply expects this content, not the preview's.
    if (store && store.expect && key in store.expect) store.expect[key] = hash(text);
    return { data: next, hash: hash(text) };
  }
  throw errors.conflict(`${file} kept changing while cchost edited it. Try again.`);
}

module.exports = { patchJson, hash, fileHash, readJson, noteRead, recordReads, checkExpect, withExpect, write };
