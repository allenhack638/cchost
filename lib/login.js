'use strict';

// `cchost login move|swap`: moves a Claude subscription login between two
// profiles. The login is copied, read back and compared, and only then
// removed from its old place, so it is never in no place at all. Right before
// the removal the source is compared with what was read at the start; if
// Claude refreshed it meanwhile, everything is rolled back. A swap parks one
// login in a temporary item first. The account details in .claude.json and
// the org policy files go with the login; account-scoped caches are cleared
// so Claude fetches them again. Everything touched is backed up first (the
// backup holds logins: 0600, deleted after 7 days).

const fs = require('fs');
const path = require('path');

const accounts = require('./accounts');
const keychain = require('./keychain');
const backupLib = require('./backup');
const jsonfile = require('./jsonfile');
const profiles = require('./profiles');
const envLib = require('./env');
const errors = require('./errors');
const lock = require('./lock');

// Keys in .claude.json that describe the signed-in account or its org.
const CACHE_KEYS = [
  'orgModelDefaultCache',
  'modelAccessCache',
  'additionalModelOptionsCache',
  'cachedExtraUsageDisabledReason',
  'managedSettingsNoticeSeenOrg',
  'cachedUsageUtilization',
  'metricsStatusCacheByPrincipal',
  'clientDataCacheSlots',
];
// The org's managed policy, fetched by Claude into the config dir.
const POLICY_RE = /^(?:remote-settings|policy-limits)\.json/;

const line = (kind, text, label = 'login') => ({ n: null, resource: null, label, kind, text });

const liveOn = (dir) => require('./sessions').liveSessions({ configDir: dir });

function resolve(name) {
  if (typeof name !== 'string' || !name) throw errors.usage('Two profile names are needed.');
  const list = accounts.list();
  let a = list.find((x) => !x.isDefault && x.name === name);
  if (!a && (name === 'default' || profiles.isAlias(name))) a = list.find((x) => x.isDefault);
  if (!a) {
    profiles.validateProfileName(name);
    throw errors.notFound(`Profile "${name}" does not exist.`);
  }
  if (a.endpoint) throw errors.refused(`"${name}" is a custom endpoint profile; it has no Claude login to move.`);
  return a;
}

function emailOf(a) {
  const data = profiles.readJsonObject(a.claudeJson);
  const email = data && data.oauthAccount && data.oauthAccount.emailAddress;
  return typeof email === 'string' && email ? envLib.maskEmail(email) : null;
}

const who = (a) => {
  const e = emailOf(a);
  return e ? `${a.name} (${e})` : a.name;
};

function policyFiles(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => POLICY_RE.test(n));
  } catch { /* no folder yet */ }
  return names.map((n) => path.join(dir, n));
}

function parseLogin(snap, a) {
  if (!snap.exists) return null;
  let obj;
  try {
    obj = JSON.parse(snap.secret);
  } catch {
    obj = null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw errors.refused(`The stored login of "${a.name}" is not in the form Claude Code writes; not touching it.`);
  }
  return obj;
}

// Whether a found item holds a Claude login. A file is read (no prompt); a
// Keychain item's secret is not, so its profile's .claude.json decides, as
// `cchost status` does. A move leaves an item with only MCP server logins in
// the source; that is not a login. runMove and runSwap check the real thing.
function holdsLogin(a, store, found) {
  if (!found.exists) return false;
  if (store.kind === 'file') return store.holdsLogin();
  const data = profiles.readJsonObject(a.claudeJson);
  return Boolean(data && data.oauthAccount != null);
}

// Everything that can be checked without reading a Keychain secret.
async function inspect(op, names, { force = false, platform = process.platform, live = liveOn } = {}) {
  const [x, y] = names.map(resolve);
  if (x.dir === y.dir) throw errors.refused(`"${names[0]}" and "${names[1]}" are the same account.`);
  const stores = [x, y].map((a) => keychain.storeFor(a, platform));
  const found = await Promise.all(stores.map((s) => s.find()));
  const logins = [x, y].map((a, i) => holdsLogin(a, stores[i], found[i]));
  const problems = [];
  for (let i = 0; i < 2; i++) {
    if (stores[i].strayProblem) problems.push(stores[i].strayProblem);
    if (await stores[i].hasOverflow()) {
      problems.push(`The login of "${[x, y][i].name}" is split over several Keychain items; cchost can't move it safely.`);
    }
  }
  if (!logins[0]) problems.push(`"${x.name}" has no stored login.`);
  if (op === 'swap' && !logins[1]) problems.push(`"${y.name}" has no stored login; use: cchost login move ${x.name} ${y.name}`);
  if (op === 'move' && logins[1] && !force) {
    problems.push(`"${y.name}" already has a stored login. Add --force to replace it (it is backed up first), or swap them: cchost login swap ${x.name} ${y.name}`);
  }
  for (const a of [x, y]) {
    const s = await live(a.dir);
    if (s.length) problems.push(`Claude is running on "${a.name}" (pid ${s.map((v) => v.pid).join(', ')}); quit it first.`);
  }
  return { x, y, stores, found, logins, problems };
}

function describe(op, { x, y, logins }, force) {
  const lines = [];
  if (op === 'move') {
    lines.push(line('change', `move the login of ${who(x)} to ${y.name}; ${x.name} is left logged out`));
    if (logins[1] && force) lines.push(line('warn', `${who(y)} loses its current login (kept in the backup for 7 days)`));
  } else {
    lines.push(line('change', `swap logins: ${who(x)} ⇄ ${who(y)}`));
  }
  lines.push(line('change', 'account details in .claude.json and org policy files go with the login; cached org data is cleared in both', 'account'));
  return lines;
}

// Preview: reads attributes only, never a stored login.
async function preview(op, names, opts = {}) {
  const info = await inspect(op, names, opts);
  const lines = info.problems.map((p) => line('error', p));
  if (!info.problems.length) lines.push(...describe(op, info, opts.force));
  lines.push(line('info', 'everything touched is backed up first; the backup holds logins and is deleted after 7 days', 'backup'));
  lines.push(line('info', `apply in a terminal: cchost login ${op} ${info.x.name} ${info.y.name}${opts.force && op === 'move' ? ' --force' : ''} (asks you to type a confirmation)`, 'apply'));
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
  if (snap.data === null) fs.rmSync(snap.file, { force: true });
  else jsonfile.write(snap.file, snap.data, snap.mode & 0o700);
}

function backupStore(tx, a, store, snap) {
  if (store.kind === 'keychain') {
    tx.keychain({ service: store.service, account: snap.account, secret: snap.secret, existed: snap.exists, dir: a.dir });
  } else {
    tx.touch(store.file, { secret: true });
  }
}

// Puts a login back as it was; one already as it was is left alone.
async function putLogin(store, snap) {
  const now = await store.read();
  if (now.exists === snap.exists && now.secret === snap.secret) return;
  if (snap.exists) await store.write(snap.secret, snap.account);
  else await store.remove(snap.account);
}

async function sameAsBefore(store, snap, a) {
  const now = await store.read();
  if (now.exists !== snap.exists || now.secret !== snap.secret) {
    throw errors.refused(`The login of "${a.name}" changed while cchost was working (Claude refreshed it?).`);
  }
}

// Undo steps run newest first; the login that was copied is put back in
// its old place before the copy is taken away.
async function rollback(undo, err, txId) {
  const failed = [];
  for (const step of undo.reverse()) {
    try {
      await step();
    } catch (e) {
      failed.push(e.message);
    }
  }
  const msg = failed.length
    ? `${err.message} Undoing it failed too (${failed.join('; ')}). Put everything back with: cchost restore ${txId}`
    : `${err.message} Nothing was changed: every step was undone.`;
  throw Object.assign(errors.refused(msg), { rolledBack: !failed.length });
}

function setPolicy(dir, files) {
  for (const f of policyFiles(dir)) fs.rmSync(f, { force: true });
  for (const f of files) {
    if (f.data !== null) jsonfile.write(path.join(dir, path.basename(f.file)), f.data, f.mode & 0o700);
  }
}

// The account details and policy of each side, after the logins moved.
function moveAccounts(op, x, y, undo) {
  const json = [x, y].map((a) => snapshotFile(a.claudeJson));
  const policy = [x, y].map((a) => policyFiles(a.dir).map(snapshotFile));
  undo.push(() => json.forEach(putBack));
  undo.push(() => {
    setPolicy(x.dir, policy[0]);
    setPolicy(y.dir, policy[1]);
  });
  const read = (a) => {
    const d = profiles.readJsonObject(a.claudeJson);
    return d && d.oauthAccount !== undefined ? d.oauthAccount : undefined;
  };
  const [accX, accY] = [read(x), read(y)];
  const set = (a, acc) => jsonfile.patchJson(a.claudeJson, (d) => {
    if (acc === undefined) delete d.oauthAccount;
    else d.oauthAccount = acc;
    for (const k of CACHE_KEYS) delete d[k];
  }, { mode: 0o600 });
  set(y, accX);
  set(x, op === 'swap' ? accY : undefined);
  setPolicy(y.dir, policy[0]);
  setPolicy(x.dir, op === 'swap' ? policy[1] : []);
}

// Policy files are recorded under both folders, so a restore also deletes
// the ones the change creates where there were none.
function startBackup(op, x, y, stores, snaps) {
  const tx = backupLib.begin(`login-${op}-${x.name}-${y.name}`);
  [x, y].forEach((a, i) => backupStore(tx, a, stores[i], snaps[i]));
  const names = new Set([x, y].flatMap((a) => policyFiles(a.dir).map((f) => path.basename(f))));
  for (const a of [x, y]) {
    tx.touch(a.claudeJson);
    for (const n of names) tx.touch(path.join(a.dir, n));
  }
  return tx;
}

async function runMove({ x, y, stores }, force) {
  const [from, to] = stores;
  const snaps = [await from.read(), await to.read()];
  const objFrom = parseLogin(snaps[0], x);
  const objTo = parseLogin(snaps[1], y);
  if (!objFrom || !objFrom.claudeAiOauth) throw errors.refused(`"${x.name}" has no stored login.`);
  if (objTo && objTo.claudeAiOauth && !force) throw errors.refused(`"${y.name}" already has a stored login. Add --force to replace it.`);
  // Other keys in the item (MCP server logins) stay with their profile.
  const newTo = JSON.stringify({ ...(objTo || {}), claudeAiOauth: objFrom.claudeAiOauth });
  const rest = { ...objFrom };
  delete rest.claudeAiOauth;
  const newFrom = Object.keys(rest).length ? JSON.stringify(rest) : null;
  const toAccount = snaps[1].account || snaps[0].account;
  to.check(newTo, toAccount);
  if (newFrom) from.check(newFrom, snaps[0].account);

  const tx = startBackup('move', x, y, stores, snaps);
  const undo = [];
  // The copy is only taken away once the source is back and verified.
  let sourceBack = true;
  try {
    undo.push(async () => {
      if (!sourceBack) throw errors.refused(`the login was kept in "${y.name}" because "${x.name}" could not be put back`);
      await putLogin(to, snaps[1]);
    });
    await to.write(newTo, toAccount);
    moveAccounts('move', x, y, undo);
    await sameAsBefore(from, snaps[0], x);
    undo.push(async () => {
      try {
        await putLogin(from, snaps[0]);
        await sameAsBefore(from, snaps[0], x);
      } catch (e) {
        sourceBack = false;
        throw e;
      }
    });
    if (newFrom) await from.write(newFrom, snaps[0].account);
    else {
      await from.remove(snaps[0].account);
      if ((await from.find()).exists) throw errors.refused(`The old login of "${x.name}" could not be removed.`);
    }
  } catch (err) {
    await rollback(undo, err, tx.id);
  }
  return tx.done();
}

async function runSwap({ x, y, stores }) {
  const [a, b] = stores;
  const temp = a.temp();
  const snaps = [await a.read(), await b.read()];
  const objA = parseLogin(snaps[0], x);
  const objB = parseLogin(snaps[1], y);
  for (const [obj, p] of [[objA, x], [objB, y]]) {
    if (!obj || !obj.claudeAiOauth) throw errors.refused(`"${p.name}" has no stored login.`);
  }
  if ((await temp.find()).exists) {
    throw errors.refused(`A copy left by an earlier swap still exists (${temp.label}); check both logins and delete it before swapping again.`);
  }
  const newA = JSON.stringify({ ...objA, claudeAiOauth: objB.claudeAiOauth });
  const newB = JSON.stringify({ ...objB, claudeAiOauth: objA.claudeAiOauth });
  temp.check(snaps[0].secret, snaps[0].account);
  a.check(newA, snaps[0].account);
  b.check(newB, snaps[1].account);

  const tx = startBackup('swap', x, y, stores, snaps);
  const undo = [];
  try {
    undo.push(() => temp.remove(snaps[0].account));
    await temp.write(snaps[0].secret, snaps[0].account);
    await sameAsBefore(a, snaps[0], x);
    undo.push(() => putLogin(a, snaps[0]));
    await a.write(newA, snaps[0].account);
    await sameAsBefore(b, snaps[1], y);
    undo.push(() => putLogin(b, snaps[1]));
    await b.write(newB, snaps[1].account);
    moveAccounts('swap', x, y, undo);
  } catch (err) {
    await rollback(undo, err, tx.id);
  }
  let leftover = null;
  try {
    await temp.remove(snaps[0].account);
  } catch {
    leftover = temp.label;
  }
  return { id: tx.done(), leftover };
}

// Moves or swaps for real. Throws (after rolling back) on any failure.
async function apply(op, names, opts = {}) {
  const { force = false, live = liveOn } = opts;
  return lock.withStateLockAsync(async () => {
    const info = await inspect(op, names, opts);
    if (info.problems.length) throw errors.refused(info.problems.join('\n'));
    const before = describe(op, info, force).map((l) => (l.kind === 'warn'
      ? { ...l, kind: 'info', text: `the login ${info.y.name} had before is in the backup` }
      : { ...l, text: l.text.replace(/^move /, 'moved ').replace(/^swap /, 'swapped ') }));
    let id;
    let leftover = null;
    if (op === 'move') id = await runMove(info, force);
    else ({ id, leftover } = await runSwap(info));
    const lines = [...before];
    if (leftover) lines.push(line('warn', `could not delete ${leftover}; it holds a copy of a login, delete it yourself`));
    for (const a of [info.x, info.y]) {
      const s = await live(a.dir);
      if (s.length) lines.push(line('warn', `Claude started on "${a.name}" during the change (pid ${s.map((v) => v.pid).join(', ')}); restart it`));
    }
    lines.push(line('info', `check with: cchost use ${info.y.name}, then /status`, 'next'));
    if (id) lines.push(line('info', `undo: cchost restore ${id} (the backup holds logins and is deleted after 7 days)`, 'backup'));
    return lines;
  });
}

module.exports = { preview, apply, CACHE_KEYS, POLICY_RE };
