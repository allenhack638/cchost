'use strict';

// Owned file locks under ~/.claude-profiles. Only the owner removes its lock,
// and keeps it fresh while it holds it. Others remove one only once it
// expired (owner gone, or not refreshed for staleMs), under a guard made for
// that one lock: no reclaimer ever removes another's guard, so two can't both
// act on it and drop a fresh lock.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

const errors = require('./errors');

const HALF_WRITTEN_MS = 60 * 1000;
const UPDATE_STALE_MS = 60 * 60 * 1000;
const STATE_STALE_MS = 10 * 60 * 1000;
const STATE_WAIT_MS = 5000;
const GUARD_LEVELS = 10;
const RELEASE_RETRY_MS = 2000;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function mtimeOf(p) {
  try {
    return fs.lstatSync(p).mtimeMs;
  } catch {
    return null;
  }
}

function readLock(file) {
  const mtimeMs = mtimeOf(file);
  if (mtimeMs === null) return null;
  let held = null;
  try {
    held = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* still being written, or damaged */ }
  return { held, mtimeMs };
}

const tokenOf = (lock) => (lock && lock.held ? lock.held.token : undefined);
const sameLock = (a, b) => Boolean(a && b) && a.mtimeMs === b.mtimeMs && tokenOf(a) === tokenOf(b);

// Windows refuses to open a file another process is deleting.
const taken = (e) => e.code === 'EEXIST' || (process.platform === 'win32' && (e.code === 'EPERM' || e.code === 'EACCES'));

// Windows can briefly refuse a delete (EBUSY/EPERM); rmSync retries those.
// If it still refuses, another process is deleting the same file: a guard or
// lock left behind is skipped as stale later, so that is not an error.
function rm(p) {
  try {
    fs.rmSync(p, { force: true, maxRetries: 5, retryDelay: 10 });
  } catch (e) {
    if (!(process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(e.code))) throw e;
  }
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function createLock(name, { staleMs }) {
  const file = () => path.join(os.homedir(), '.claude-profiles', name);
  let myToken = null;
  let beat = null;

  function expired({ held, mtimeMs }, now) {
    if (!held || !Number.isInteger(held.pid)) return now - mtimeMs > HALF_WRITTEN_MS;
    return !alive(held.pid) || now - mtimeMs > staleMs;
  }

  // One guard name per lock seen; a guard left by a crash is skipped for the
  // next level, never removed while someone may hold it.
  function guarded(seen, fn, now) {
    const base = `${file()}.guard-${tokenOf(seen) || `m${seen.mtimeMs}`}`;
    for (let level = 0; level < GUARD_LEVELS; level++) {
      const guard = `${base}.${level}`;
      try {
        fs.writeFileSync(guard, String(process.pid), { flag: 'wx', mode: 0o600 });
      } catch (e) {
        if (!taken(e)) throw e;
        const m = mtimeOf(guard);
        if (m === null || now - m > HALF_WRITTEN_MS) continue;
        return;
      }
      try {
        fn();
      } finally {
        rm(guard);
      }
      return;
    }
  }

  // Guards only ever matter for a lock that is gone once we hold ours.
  function dropGuards(f) {
    const prefix = `${path.basename(f)}.guard-`;
    for (const n of fs.readdirSync(path.dirname(f))) {
      if (n.startsWith(prefix)) rm(path.join(path.dirname(f), n));
    }
  }

  function refresh() {
    const f = file();
    if (!myToken || tokenOf(readLock(f)) !== myToken) return;
    const t = new Date();
    try {
      fs.utimesSync(f, t, t);
    } catch { /* released meanwhile */ }
  }

  function acquire(now = Date.now()) {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const token = crypto.randomBytes(8).toString('hex');
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.writeFileSync(f, JSON.stringify({ pid: process.pid, at: now, token }), { flag: 'wx', mode: 0o600 });
        myToken = token;
        dropGuards(f);
        beat = setInterval(refresh, Math.max(10, Math.floor(staleMs / 4)));
        beat.unref();
        return true;
      } catch (e) {
        if (!taken(e)) throw e;
      }
      const seen = readLock(f);
      if (!seen) continue;
      if (!expired(seen, now)) return false;
      guarded(seen, () => {
        if (sameLock(readLock(f), seen)) rm(f);
      }, now);
    }
    return false;
  }

  // Ours can't be replaced while we hold it: others only remove an expired lock.
  // A read that fails for another reason than the file being gone (Windows:
  // scanner or another process briefly holding it) is retried, or our lock
  // would stay behind looking alive and block everyone.
  function release() {
    clearInterval(beat);
    beat = null;
    const f = file();
    const until = Date.now() + RELEASE_RETRY_MS;
    while (myToken) {
      try {
        fs.lstatSync(f);
        if (JSON.parse(fs.readFileSync(f, 'utf8')).token === myToken) fs.rmSync(f, { force: true, maxRetries: 5, retryDelay: 10 });
        break;
      } catch (e) {
        if (e.code === 'ENOENT' || Date.now() >= until) break;
        sleepSync(10);
      }
    }
    myToken = null;
  }

  function isLocked(now = Date.now()) {
    const seen = readLock(file());
    return Boolean(seen) && !expired(seen, now);
  }

  return { file, acquire, release, isLocked };
}

const update = createLock('.claude-update.lock', { staleMs: UPDATE_STALE_MS });
const state = createLock('.cchost-state.lock', { staleMs: STATE_STALE_MS });
const holding = new AsyncLocalStorage();

const busy = () => errors.refused('Another cchost change is running. Try again in a moment.');
const backoff = () => 10 + Math.floor(Math.random() * 20);

function run(fn) {
  let res;
  try {
    res = holding.run(true, fn);
  } catch (err) {
    state.release();
    throw err;
  }
  if (res && typeof res.then === 'function') return Promise.resolve(res).finally(() => state.release());
  state.release();
  return res;
}

// Runs fn holding the state lock; fn may return a promise. Nested calls from
// inside fn (also after an await) reuse the lock instead of waiting on it.
// Waits by blocking: for short CLI writes only.
function withStateLock(fn, { wait = STATE_WAIT_MS } = {}) {
  if (holding.getStore()) return fn();
  const until = Date.now() + wait;
  while (!state.acquire()) {
    if (Date.now() >= until) throw busy();
    sleepSync(backoff());
  }
  return run(fn);
}

// The same, waiting without blocking the event loop (the web view's server).
async function withStateLockAsync(fn, { wait = STATE_WAIT_MS } = {}) {
  if (holding.getStore()) return fn();
  const until = Date.now() + wait;
  while (!state.acquire()) {
    if (Date.now() >= until) throw busy();
    await new Promise((r) => setTimeout(r, backoff()));
  }
  return run(fn);
}

module.exports = {
  alive,
  createLock,
  update,
  withStateLock,
  withStateLockAsync,
  isStateLocked: () => state.isLocked(),
  stateLockFile: () => state.file(),
  STATE_STALE_MS,
  UPDATE_STALE_MS,
};
