'use strict';

// Every git call cchost makes. A repo's own config can name programs git runs
// (core.fsmonitor, hooks, filter and diff drivers, an external diff, gpg);
// those are switched off so reading a repo never runs its code.

const { execFile } = require('child_process');

const TIMEOUT_MS = 10000;
const BASE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'diff.external=true', '-c', 'log.showSignature=false', '--no-optional-locks'];
// Per driver, every key that names a program. Empty turns a filter or textconv
// off; an external diff or merge can't be emptied, so it gets a no-op instead.
const DRIVER_KEYS = {
  filter: { clean: '', smudge: '', process: '' },
  diff: { textconv: '', command: 'true' },
  merge: { driver: 'false' },
};

function git(argv, timeout) {
  return new Promise((resolve, reject) => {
    execFile('git', argv, { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

// Reading config runs nothing. Driver names can be anything, so each one the
// repo names is looked up and overridden.
async function driversOff(root, timeout) {
  let names = '';
  try {
    names = (await git([...BASE, '-C', root, 'config', '-z', '--name-only', '--get-regexp', '^(filter|diff|merge)\\.'], timeout)).stdout;
  } catch (err) {
    if (err.code !== 1) throw err;
  }
  const drivers = new Set();
  for (const name of names.split('\0')) {
    const first = name.indexOf('.');
    const last = name.lastIndexOf('.');
    if (last > first) drivers.add(name.slice(0, last));
  }
  return [...drivers].flatMap((d) => Object.entries(DRIVER_KEYS[d.split('.')[0]]).flatMap(([k, v]) => ['-c', `${d}.${k}=${v}`]));
}

async function safeGit(root, args, { timeout = TIMEOUT_MS } = {}) {
  return git([...BASE, ...(await driversOff(root, timeout)), '-C', root, ...args], timeout);
}

module.exports = { safeGit };
