'use strict';

// Every git call cchost makes. A repo's own config can name programs git runs
// (core.fsmonitor, hooks); those are switched off so reading a repo never
// runs its code.

const { execFile } = require('child_process');

const TIMEOUT_MS = 10000;

function safeGit(root, args, { timeout = TIMEOUT_MS } = {}) {
  const argv = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '--no-optional-locks', '-C', root, ...args];
  return new Promise((resolve, reject) => {
    execFile('git', argv, { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

module.exports = { safeGit };
