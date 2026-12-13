#!/usr/bin/env node
'use strict';

// A stand-in for macOS `security` that keeps generic passwords in the JSON
// file $FAKE_SEC_STORE: { "<service>": { "account": "...", "secret": "..." } }.
// Every call must name the keychain file $CCHOST_KEYCHAIN last, and every
// argv is appended to $FAKE_SEC_LOG. Faults, from $FAKE_SEC_FAULTS (JSON):
//   failWrite: [service...]           writes to these exit 1
//   failDelete: [service...]          deletes of these exit 1
//   refresh: { after: svc, change: svc2 }  after the first write to svc,
//                                     svc2's secret gets "-refreshed" added
//   keep: [service...]                writes to these exit 0 but store nothing
//   deleteThenFail: [service...]      deletes of these happen, then exit 1

const fs = require('fs');

const store = process.env.FAKE_SEC_STORE;
const faults = JSON.parse(process.env.FAKE_SEC_FAULTS || '{}');
const load = () => (fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : {});
const save = (d) => fs.writeFileSync(store, JSON.stringify(d, null, 2));
const log = (args) => process.env.FAKE_SEC_LOG && fs.appendFileSync(process.env.FAKE_SEC_LOG, `${JSON.stringify(args)}\n`);

function opts(args) {
  const o = { rest: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (['-s', '-a', '-X', '-w'].includes(a) && a !== '-w') o[a] = args[++i];
    else if (a === '-w' || a === '-U') o[a] = true;
    else o.rest.push(a);
  }
  return o;
}

function needKeychain(o) {
  if (o.rest[o.rest.length - 1] !== process.env.CCHOST_KEYCHAIN) {
    process.stderr.write('fake security: keychain path missing\n');
    process.exit(99);
  }
}

function attrs(svc, item) {
  return `keychain: "${process.env.CCHOST_KEYCHAIN}"\nclass: "genp"\nattributes:\n    "acct"<blob>="${item.account}"\n    "svce"<blob>="${svc}"\n`;
}

function command(args) {
  const [cmd, ...rest] = args;
  const o = opts(rest);
  needKeychain(o);
  const data = load();
  if (cmd === 'find-generic-password') {
    const item = data[o['-s']];
    if (!item || (o['-a'] && item.account !== o['-a'])) {
      process.stderr.write('security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n');
      return 44;
    }
    process.stdout.write(o['-w'] ? `${item.secret}\n` : attrs(o['-s'], item));
    return 0;
  }
  if (cmd === 'add-generic-password') {
    const svc = o['-s'];
    if ((faults.failWrite || []).includes(svc)) {
      process.stderr.write('security: SecKeychainItemCreateFromContent: write failed\n');
      return 1;
    }
    if ((faults.keep || []).includes(svc)) return 0;
    if (data[svc] && !o['-U']) {
      process.stderr.write('security: The specified item already exists in the keychain.\n');
      return 45;
    }
    data[svc] = { account: o['-a'], secret: Buffer.from(o['-X'], 'hex').toString('utf8') };
    const r = faults.refresh;
    if (r && r.after === svc && !data.__refreshed && data[r.change]) {
      data[r.change].secret += '-refreshed';
      data.__refreshed = true;
    }
    save(data);
    return 0;
  }
  if (cmd === 'delete-generic-password') {
    if ((faults.failDelete || []).includes(o['-s'])) {
      process.stderr.write('security: delete failed\n');
      return 1;
    }
    if (!data[o['-s']]) return 44;
    delete data[o['-s']];
    save(data);
    if ((faults.deleteThenFail || []).includes(o['-s'])) {
      process.stderr.write('security: delete interrupted\n');
      return 1;
    }
    return 0;
  }
  if (cmd === 'dump-keychain') {
    for (const [svc, item] of Object.entries(data)) if (!svc.startsWith('__')) process.stdout.write(attrs(svc, item));
    return 0;
  }
  process.stderr.write(`fake security: unknown command ${cmd}\n`);
  return 2;
}

// `security -i` reads commands from stdin; quoted words keep their spaces.
function split(lineText) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(lineText))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

const argv = process.argv.slice(2);
log(argv);
if (argv[0] === '-i') {
  const input = fs.readFileSync(0, 'utf8');
  let code = 0;
  for (const l of input.split('\n')) {
    if (!l.trim()) continue;
    if (l.length > 4096) {
      process.stderr.write('security: line too long\n');
      code = 1;
      continue;
    }
    const c = command(split(l));
    if (c) code = c;
  }
  process.exit(code);
}
process.exit(command(argv));
