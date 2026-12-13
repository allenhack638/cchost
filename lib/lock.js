'use strict';

// Owned file locks under ~/.claude-profiles. Only the owner removes its lock;
// others remove one only once it expired (owner gone, or held past staleMs),
// and do so under a short guard so two reclaimers can't drop a fresh lock.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

const errors = require('./errors');

const HALF_WRITTEN_MS = 60 * 1000;
// Longer than a Claude update can hold it (install + setup), so only a lost lock expires.
const UPDATE_STALE_MS = 60 * 60 * 1000;
const STATE_STALE_MS = 10 * 60 * 1000;
const STATE_WAIT_MS = 5000;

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

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function createLock(name, { staleMs }) {
  const file = () => path.join(os.homedir(), '.claude-profiles', name);
  let myToken = null;

  function expired({ held, mtimeMs }, now) {
    if (!held || !Number.isInteger(held.pid)) return now - mtimeMs > HALF_WRITTEN_MS;
    return !alive(held.pid) || now - held.at > staleMs;
  }

  function guarded(fn, now) {
    const guard = `${file()}.guard`;
    try {
      fs.writeFileSync(guard, String(process.pid), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const m = mtimeOf(guard);
      if (m !== null && now - m > HALF_WRITTEN_MS) fs.rmSync(guard, { force: true });
      return;
    }
    try {
      fn();
    } finally {
      fs.rmSync(guard, { force: true });
    }
  }

  function acquire(now = Date.now()) {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const token = crypto.randomBytes(8).toString('hex');
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.writeFileSync(f, JSON.stringify({ pid: process.pid, at: now, token }), { flag: 'wx', mode: 0o600 });
        myToken = token;
        return true;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      const seen = readLock(f);
      if (!seen) continue;
      if (!expired(seen, now)) return false;
      guarded(() => {
        if (sameLock(readLock(f), seen)) fs.rmSync(f, { force: true });
      }, now);
    }
    return false;
  }

  // Ours can't be replaced while we hold it: others only remove an expired lock.
  function release() {
    const f = file();
    if (myToken && tokenOf(readLock(f)) === myToken) fs.rmSync(f, { force: true });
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

// Runs fn holding the state lock; fn may return a promise. Nested calls from
// inside fn (also after an await) reuse the lock instead of waiting on it.
function withStateLock(fn, { wait = STATE_WAIT_MS } = {}) {
  if (holding.getStore()) return fn();
  const until = Date.now() + wait;
  while (!state.acquire()) {
    if (Date.now() >= until) throw errors.refused('Another cchost change is running. Try again in a moment.');
    sleepSync(10 + Math.floor(Math.random() * 20));
  }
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

module.exports = {
  alive,
  createLock,
  update,
  withStateLock,
  isStateLocked: () => state.isLocked(),
  stateLockFile: () => state.file(),
  STATE_STALE_MS,
  UPDATE_STALE_MS,
};
