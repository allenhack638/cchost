'use strict';

// The one place cchost talks to the macOS Keychain, always through the
// `security` tool with a timeout. Secrets never go on the command line:
// writes go over stdin to `security -i`, hex-encoded, and a line too long for
// it is refused rather than passed as an argument. The tool is always
// /usr/bin/security, never one found on PATH (it is handed logins);
// CCHOST_SECURITY_BIN (an absolute path) replaces it in tests. CCHOST_KEYCHAIN
// (a keychain file path) is added to every call; tests and sandboxes use it
// so the login keychain is never touched.
//
// Claude Code keeps a login in the Keychain on macOS and in
// <configDir>/.credentials.json elsewhere; storeFor() hides which.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawnSync } = require('child_process');

const errors = require('./errors');

const TIMEOUT_MS = 10000;
const MAX_LINE = 4000;
const NOT_FOUND = 44;
const SAFE_RE = /^[\w.@ +-]+$/;
const SWAP_PREFIX = 'cchost-swap ';

const SYSTEM_SECURITY = '/usr/bin/security';

function securityBin() {
  const p = process.env.CCHOST_SECURITY_BIN;
  if (!p) return SYSTEM_SECURITY;
  if (!path.isAbsolute(p)) throw errors.usage('CCHOST_SECURITY_BIN must be an absolute path.');
  return p;
}

function keychainArgs() {
  const p = process.env.CCHOST_KEYCHAIN;
  if (!p) return [];
  if (!path.isAbsolute(p) || /["\\\n\r]/.test(p)) throw errors.usage('CCHOST_KEYCHAIN must be an absolute keychain file path without quotes.');
  return [p];
}

function safe(what, value) {
  if (typeof value !== 'string' || !SAFE_RE.test(value)) throw errors.refused(`The Keychain ${what} has unexpected characters; not touching it.`);
  return value;
}

function unavailable(detail) {
  return errors.refused(`Could not use the Keychain (${detail}).`);
}

function run(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(securityBin(), args, { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') {
        reject(unavailable(err.killed ? 'timed out' : err.code === 'ENOENT' ? 'the security tool is missing' : 'it did not answer'));
        return;
      }
      resolve({ code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

function runSync(args) {
  let bin;
  try {
    bin = securityBin();
  } catch {
    return null;
  }
  const res = spawnSync(bin, args, { encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  return res.error ? null : res;
}

const accountOf = (stdout) => {
  const m = /"acct"<blob>="([^"\n]*)"/.exec(stdout);
  return m ? m[1] : null;
};

const servicesOf = (stdout) => {
  const out = new Set();
  const re = /"svce"<blob>="([^"\n]*)"/g;
  let m;
  while ((m = re.exec(stdout))) out.add(m[1]);
  return [...out];
};

// Attributes only: never the secret, so never a prompt.
async function find(service) {
  const res = await run(['find-generic-password', '-s', safe('service', service), ...keychainArgs()]);
  if (res.code === NOT_FOUND) return { exists: false, account: null };
  if (res.code !== 0) throw unavailable(`security exited ${res.code}`);
  return { exists: true, account: accountOf(res.stdout) };
}

// true / false, or null when the Keychain can't be asked (doctor).
function findSync(service) {
  const res = runSync(['find-generic-password', '-s', service, ...keychainArgs()]);
  if (!res) return null;
  if (res.status === 0) return true;
  return res.status === NOT_FOUND ? false : null;
}

async function listServices() {
  const res = await run(['dump-keychain', ...keychainArgs()]);
  if (res.code !== 0) throw unavailable(`security exited ${res.code}`);
  return servicesOf(res.stdout);
}

function listServicesSync() {
  const res = runSync(['dump-keychain', ...keychainArgs()]);
  if (!res || res.status !== 0) return null;
  return servicesOf(res.stdout);
}

// Claude Code splits a login too big for one item into "<service>-overflow-N".
async function hasOverflow(service) {
  return (await listServices()).some((s) => s.startsWith(`${service}-overflow`));
}

// The stored text, or null. security prints it as hex when it is not
// printable; Claude's logins are JSON, so hex that decodes to JSON is decoded.
async function readSecret(service, account) {
  const args = ['find-generic-password', '-s', safe('service', service)];
  if (account) args.push('-a', safe('account', account));
  const res = await run([...args, '-w', ...keychainArgs()]);
  if (res.code === NOT_FOUND) return null;
  if (res.code !== 0) throw unavailable(`security exited ${res.code}`);
  const text = res.stdout.replace(/\r?\n$/, '');
  if (!isJson(text) && /^(?:[0-9a-f]{2})+$/i.test(text)) {
    const decoded = Buffer.from(text, 'hex').toString('utf8');
    if (isJson(decoded)) return decoded;
  }
  return text;
}

function isJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function writeLine(service, account, secret) {
  const hex = Buffer.from(String(secret), 'utf8').toString('hex');
  const kc = keychainArgs().map((p) => ` "${p}"`).join('');
  return `add-generic-password -U -a "${safe('account', account)}" -s "${safe('service', service)}" -X "${hex}"${kc}\n`;
}

// Throws before anything runs if the secret can't be written safely.
function checkWritable(service, account, secret) {
  if (Buffer.byteLength(writeLine(service, account, secret)) > MAX_LINE) {
    throw errors.refused('This login is too large to write to the Keychain safely (security -i takes lines of up to 4000 bytes); nothing was changed.');
  }
}

// -U updates an existing item in place, keeping who may read it. Read back
// and compared; any difference is a failure.
async function write(service, account, secret) {
  checkWritable(service, account, secret);
  const res = await run(['-i'], writeLine(service, account, secret));
  if (res.code !== 0 || res.stderr.trim()) throw errors.refused('The Keychain refused the write.');
  if ((await readSecret(service, account)) !== String(secret)) throw errors.refused('The Keychain did not keep what cchost wrote.');
}

async function remove(service, account) {
  const args = ['delete-generic-password', '-s', safe('service', service)];
  if (account) args.push('-a', safe('account', account));
  const res = await run([...args, ...keychainArgs()]);
  if (res.code !== 0 && res.code !== NOT_FOUND) throw unavailable(`security exited ${res.code}`);
}

const defaultAccount = () => {
  try {
    return os.userInfo().username;
  } catch {
    return 'claude';
  }
};

function keychainStore(service, label) {
  return {
    kind: 'keychain',
    service,
    label,
    find: () => find(service),
    async read() {
      const f = await find(service);
      if (!f.exists) return { exists: false, account: null, secret: null };
      const secret = await readSecret(service, f.account);
      return secret === null ? { exists: false, account: null, secret: null } : { exists: true, account: f.account, secret };
    },
    hasOverflow: () => hasOverflow(service),
    check: (secret, account) => checkWritable(service, account || defaultAccount(), secret),
    write: (secret, account) => write(service, account || defaultAccount(), secret),
    remove: (account) => remove(service, account),
    temp: () => keychainStore(`${SWAP_PREFIX}${service}`, `${label} (swap copy)`),
  };
}

function fileStore(file, label) {
  const readText = () => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  };
  return {
    kind: 'file',
    file,
    label,
    find: async () => ({ exists: fs.existsSync(file), account: null }),
    // Whether the file holds a Claude login (not just MCP server logins).
    holdsLogin() {
      try {
        const obj = JSON.parse(readText());
        return Boolean(obj && typeof obj === 'object' && obj.claudeAiOauth);
      } catch {
        return false;
      }
    },
    async read() {
      const secret = readText();
      return { exists: secret !== null, account: null, secret };
    },
    hasOverflow: async () => false,
    check: () => {},
    async write(secret) {
      require('./jsonfile').write(file, String(secret), 0o600);
      require('./env').secureFile(file);
      if (readText() !== String(secret)) throw errors.refused(`${file} did not keep what cchost wrote.`);
    },
    async remove() {
      fs.rmSync(file, { force: true });
      if (fs.existsSync(file)) throw errors.refused(`Could not delete ${file}.`);
    },
    temp: () => fileStore(path.join(path.dirname(file), '.credentials.cchost-swap.json'), `${label} (swap copy)`),
  };
}

const SERVICE = 'Claude Code-credentials';

function serviceFor(configDir, isDefault = false) {
  if (isDefault) return SERVICE;
  return `${SERVICE}-${require('crypto').createHash('sha256').update(configDir).digest('hex').slice(0, 8)}`;
}

// Where an account's login lives. On macOS a .credentials.json in the folder
// is reported as `strayFile` (with `strayProblem`); callers refuse when it
// would leave two logins.
function storeFor({ dir, isDefault = false, name }, platform = process.platform) {
  const file = path.join(dir, '.credentials.json');
  const label = `login of ${name || path.basename(dir)}`;
  if (platform === 'darwin') {
    const store = keychainStore(serviceFor(dir, isDefault), label);
    if (fs.existsSync(file)) {
      store.strayFile = file;
      store.strayProblem = `"${name}" has a .credentials.json file as well as the Keychain; cchost won't guess which login is current.`;
    }
    return store;
  }
  return fileStore(file, label);
}

module.exports = {
  find, findSync, listServices, listServicesSync, hasOverflow, readSecret, write, remove, checkWritable,
  serviceFor, storeFor, securityBin, SERVICE, MAX_LINE,
};
