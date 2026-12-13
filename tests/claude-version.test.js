import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import install from '../lib/claude-install.js';
import update from '../lib/update.js';
import doctor from '../lib/doctor.js';
import profiles from '../lib/profiles.js';
import cli from '../lib/cli/index.js';

const isWin = process.platform === 'win32';
const PAST = (Date.now() - 60 * 60 * 1000) / 1000;

// Fake npm: `view` answers from $FAKE_PUBLISHED, `install` swaps the program.
const FAKE_NPM = `#!/bin/sh
PATH="$PATH:/usr/bin:/bin"
echo "$*" >> "$FAKE_LOG"
if [ "$1" = view ]; then
  spec="\${2#@anthropic-ai/claude-code@}"
  case "$spec" in latest) echo "$FAKE_LATEST"; exit 0;; stable) echo "$FAKE_STABLE"; exit 0;; esac
  [ -n "$FAKE_OFFLINE" ] && { echo 'npm error code ENOTFOUND' >&2; exit 1; }
  for v in $FAKE_PUBLISHED; do [ "$v" = "$spec" ] && { echo "$v"; exit 0; }; done
  echo 'npm error code E404' >&2
  exit 1
fi
if [ "$1" = install ]; then
  [ -n "$FAKE_FAIL" ] && exit 1
  for a; do last="$a"; done
  v="\${last#@anthropic-ai/claude-code@}"
  [ "$v" = latest ] && v="$FAKE_LATEST"
  exe="$FAKE_ROOT/@anthropic-ai/claude-code/bin/claude.exe"
  printf '#!/bin/sh\\necho "%s (Claude Code)"\\n' "$v" > "$exe.tmp"
  chmod 755 "$exe.tmp"
  mv "$exe.tmp" "$exe"
  exit 0
fi
exit 1
`;

// Fake native claude: each version is a file named after it; the launcher links to one.
const FAKE_NATIVE = `#!/bin/sh
PATH="$PATH:/usr/bin:/bin"
self="$0"; t=$(readlink "$self"); [ -n "$t" ] && self="$t"
if [ "$1" = install ]; then
  echo "claude $*" >> "$FAKE_LOG"
  d=$(dirname "$self"); cp "$self" "$d/$2"; ln -sf "$d/$2" "$FAKE_LINK"
  exit 0
fi
echo "$(basename "$self") (Claude Code)"
`;

describe.skipIf(isWin)('cchost update claude --version / --rollback / --pin', () => {
  let tmp;
  let root;
  let npmBin;
  let tools;
  let log;
  let originalHomedir;
  const saved = {};
  const ENV = ['CCHOST_NPM_ROOT', 'PATH', 'FAKE_LOG', 'FAKE_ROOT', 'FAKE_OFFLINE', 'FAKE_PUBLISHED', 'FAKE_LATEST', 'FAKE_STABLE', 'FAKE_LINK', 'FAKE_FAIL'];

  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
  const installs = () => calls().filter((c) => /^(install|claude install)/.test(c));
  const historyFile = () => path.join(tmp, '.claude-profiles', '.claude-versions.json');
  const history = () => JSON.parse(fs.readFileSync(historyFile(), 'utf8')).history;

  function npmInstalled(version) {
    const pkg = path.join(root, '@anthropic-ai', 'claude-code');
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), '{}');
    const exe = path.join(pkg, 'bin', 'claude.exe');
    fs.writeFileSync(exe, `#!/bin/sh\necho "${version} (Claude Code)"\n`, { mode: 0o755 });
    fs.utimesSync(exe, PAST, PAST);
    fs.symlinkSync(exe, path.join(npmBin, 'claude'));
    process.env.PATH = [tools, npmBin].join(path.delimiter);
  }

  function nativeInstalled(version, dir = path.join(tmp, 'local', 'share', 'claude', 'versions')) {
    fs.mkdirSync(dir, { recursive: true });
    const exe = path.join(dir, version);
    fs.writeFileSync(exe, FAKE_NATIVE, { mode: 0o755 });
    fs.utimesSync(exe, PAST, PAST);
    const link = path.join(tmp, 'local', 'bin', 'claude');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(exe, link);
    process.env.FAKE_LINK = link;
    process.env.PATH = [tools, path.dirname(link)].join(path.delimiter);
  }

  async function run(args, { stdin } = {}) {
    let out = '';
    let err = '';
    const o = process.stdout.write;
    const e = process.stderr.write;
    process.stdout.write = (t) => { out += t; return true; };
    process.stderr.write = (t) => { err += t; return true; };
    const prompt = cli.io.prompt;
    if (stdin !== undefined) cli.io.prompt = async () => stdin;
    try {
      const code = await cli.run(['update', 'claude', ...args]).catch((x) => { err += x.message; return x.exitCode; });
      return { code, out, err };
    } finally {
      process.stdout.write = o;
      process.stderr.write = e;
      cli.io.prompt = prompt;
    }
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-cver-'));
    root = path.join(tmp, 'npm', 'lib', 'node_modules');
    npmBin = path.join(tmp, 'npm', 'bin');
    tools = path.join(tmp, 'tools');
    log = path.join(tmp, 'calls.log');
    for (const d of [root, npmBin, tools, path.join(tmp, '.claude-profiles')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(tools, 'npm'), FAKE_NPM, { mode: 0o755 });
    originalHomedir = os.homedir;
    os.homedir = () => tmp;
    for (const k of ENV) saved[k] = process.env[k];
    Object.assign(process.env, {
      CCHOST_NPM_ROOT: root, FAKE_LOG: log, FAKE_ROOT: root,
      FAKE_PUBLISHED: '2.1.100 2.1.300 2.1.341 2.1.350 2.1.400', FAKE_LATEST: '2.1.400', FAKE_STABLE: '2.1.350',
    });
  });

  afterEach(() => {
    os.homedir = originalHomedir;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('installs an exact npm version after checking the registry, and records it first', async () => {
    npmInstalled('2.1.341');
    const r = await run(['--version=2.1.350']);
    expect(r.code).toBe(0);
    expect(calls()).toEqual([
      'view @anthropic-ai/claude-code@2.1.350 version',
      'install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@2.1.350',
    ]);
    expect(r.out).toContain('2.1.341 → 2.1.350');
    const h = history();
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ from: '2.1.341', to: '2.1.350', method: 'npm' });
    expect(fs.statSync(historyFile()).mode & 0o777).toBe(0o600);
  });

  it('resolves stable and latest to a version before installing', async () => {
    npmInstalled('2.1.341');
    expect((await run(['--version=stable'])).code).toBe(0);
    expect(installs()).toEqual(['install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@2.1.350']);
    expect(history()[0].to).toBe('2.1.350');
  });

  it.each([
    ['1.0.0; rm -rf ~'],
    ['--registry=evil'],
    ['2.1.350 --registry=evil'],
    ['2.1'],
    ['^2.1.0'],
    ['https://evil/pkg.tgz'],
    ['latest&calc'],
    ['next'],
  ])('rejects %s before running anything', async (v) => {
    npmInstalled('2.1.341');
    const r = await run([`--version=${v}`]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/version/i);
    expect(calls()).toEqual([]);
    expect(fs.existsSync(historyFile())).toBe(false);
  });

  it('rejects an injected flag passed on its own', async () => {
    npmInstalled('2.1.341');
    expect((await run(['--registry=evil'])).code).toBe(2);
    expect(calls()).toEqual([]);
  });

  it('refuses a version that is not published', async () => {
    npmInstalled('2.1.341');
    const r = await run(['--version=2.1.999']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/2\.1\.999 is not published/);
    expect(installs()).toEqual([]);
  });

  it('says so when the registry cannot be reached', async () => {
    npmInstalled('2.1.341');
    process.env.FAKE_OFFLINE = '1';
    const r = await run(['--version=2.1.350']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Could not check the npm registry/);
    expect(installs()).toEqual([]);
  });

  it('refuses a version below the minimum cchost supports', async () => {
    npmInstalled('2.1.341');
    const r = await run(['--version=2.1.100', '--force']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/older than 2\.1\.140/);
    expect(installs()).toEqual([]);
  });

  it('a downgrade needs --force without a terminal, and asks y/N at one', async () => {
    npmInstalled('2.1.341');
    const r = await run(['--version=2.1.300']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/--force/);
    expect(installs()).toEqual([]);

    const tty = [process.stdin.isTTY, process.stdout.isTTY];
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    try {
      expect((await run(['--version=2.1.300'], { stdin: 'n' })).code).toBe(1);
      expect(installs()).toEqual([]);
      expect((await run(['--version=2.1.300'], { stdin: 'y' })).code).toBe(0);
    } finally {
      [process.stdin.isTTY, process.stdout.isTTY] = tty;
    }
    expect(installs()).toHaveLength(1);
  });

  it('downgrades with --force and rolls back to the recorded version', async () => {
    npmInstalled('2.1.341');
    expect((await run(['--version=2.1.300', '--force'])).code).toBe(0);
    const r = await run(['--rollback']);
    expect(r.code).toBe(0);
    expect(installs().at(-1)).toMatch(/@2\.1\.341$/);
    expect(history().at(-1)).toMatchObject({ from: '2.1.300', to: '2.1.341', rolledBack: true });
    // Undone already: a second rollback does not bounce back.
    const again = await run(['--rollback']);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/No earlier version recorded/);
  });

  it('rollback steps back through history one update at a time', async () => {
    npmInstalled('2.1.300');
    await run(['--version=2.1.341']);
    await run(['--version=2.1.350']);
    await run(['--rollback']);
    await run(['--rollback']);
    expect(installs().map((c) => c.split('@').at(-1))).toEqual(['2.1.341', '2.1.350', '2.1.341', '2.1.300']);
  });

  it('a failed rollback leaves no undo mark: the next one still steps back one', async () => {
    npmInstalled('2.1.300');
    await run(['--version=2.1.341']);
    await run(['--version=2.1.350']);
    process.env.FAKE_FAIL = '1';
    expect((await run(['--rollback'])).code).toBe(1);
    delete process.env.FAKE_FAIL;
    expect((await run(['--rollback'])).code).toBe(0);
    expect(installs().at(-1)).toMatch(/@2\.1\.341$/);
  });

  it('a failed update is not recorded', async () => {
    npmInstalled('2.1.341');
    process.env.FAKE_FAIL = '1';
    expect((await run(['--version=2.1.350'])).code).toBe(1);
    expect(fs.existsSync(historyFile()) ? history() : []).toEqual([]);
  });

  it('an update that changes nothing is not recorded and keeps rollback possible', async () => {
    npmInstalled('2.1.341');
    await run(['--version=2.1.350']);
    process.env.FAKE_LATEST = '2.1.350';
    for (let i = 0; i < 21; i++) expect((await run([])).code).toBe(0);
    expect(history()).toHaveLength(1);
    expect((await run(['--rollback'])).code).toBe(0);
    expect(installs().at(-1)).toMatch(/@2\.1\.341$/);
  });

  it('a second update while the first is still choosing its version is refused', async () => {
    npmInstalled('2.1.341');
    let second;
    const res = await install.update({
      write: () => {}, version: '2.1.350', live: async () => [],
      view: async () => {
        second = await install.update({ write: () => {}, version: '2.1.400', live: async () => [], view: async () => '2.1.400' }).catch((e) => e);
        return '2.1.350';
      },
    });
    expect(second.message).toMatch(/Another Claude Code update is running/);
    expect(res.after).toBe('2.1.350');
    expect(installs()).toHaveLength(1);
  });

  it('a failed update with a full history keeps all 20 real changes', async () => {
    npmInstalled('2.1.341');
    const old = Array.from({ length: 20 }, (_, i) => ({ from: '2.1.300', to: '2.1.341', at: new Date(i).toISOString(), method: 'npm' }));
    fs.writeFileSync(historyFile(), JSON.stringify({ history: old }));
    process.env.FAKE_FAIL = '1';
    expect((await run(['--version=2.1.350'])).code).toBe(1);
    expect(history()).toEqual(old);
  });

  it('refuses rollback with no history', async () => {
    npmInstalled('2.1.341');
    const r = await run(['--rollback']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/No earlier version recorded/);
    expect(calls()).toEqual([]);
  });

  it('keeps the last 20 history entries', async () => {
    npmInstalled('2.1.341');
    const old = Array.from({ length: 25 }, (_, i) => ({ from: '2.1.300', to: '2.1.341', at: new Date(i).toISOString(), method: 'npm' }));
    fs.writeFileSync(historyFile(), JSON.stringify({ history: old }));
    await run(['--version=2.1.350']);
    expect(history()).toHaveLength(20);
    expect(history().at(-1).to).toBe('2.1.350');
  });

  it('dry run shows the command and changes nothing', async () => {
    npmInstalled('2.1.341');
    const r = await run(['--version=2.1.350', '--dry-run']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Would run: npm install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@2.1.350');
    expect(installs()).toEqual([]);
    expect(fs.existsSync(historyFile())).toBe(false);
  });

  it('--json prints one document', async () => {
    npmInstalled('2.1.341');
    const r = await run(['--version=2.1.350', '--json']);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, before: '2.1.341', after: '2.1.350', target: '2.1.350' });
  });

  it('options that pick a version cannot be combined', async () => {
    npmInstalled('2.1.341');
    expect((await run(['--version=2.1.350', '--rollback'])).code).toBe(2);
    expect((await run(['--pin=2.1.350', '--unpin'])).code).toBe(2);
  });

  it('a pin caps plain update, blocks newer versions, and shows in the notice and doctor', async () => {
    npmInstalled('2.1.300');
    const p = await run(['--pin=2.1.341']);
    expect(p.code).toBe(0);
    expect(profiles.readRegistry().claudePin).toBe('2.1.341');
    expect(installs()).toEqual([]);

    expect((await run([])).code).toBe(0);
    expect(installs()).toEqual(['install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@2.1.341']);

    const past = await run(['--version=2.1.350']);
    expect(past.code).toBe(1);
    expect(past.err).toMatch(/pinned at 2\.1\.341.*--unpin/);

    update.writeCache({ checkedAt: Date.now(), latest: '0.0.1', claudeLatest: '2.1.400' });
    expect(update.notice('0.0.1', '2.1.341')).toMatch(/2\.1\.400 is available.*pinned at 2\.1\.341/);
    expect(doctor.checkNewerClaude('2.1.341').message).toMatch(/pinned at 2\.1\.341/);

    expect((await run(['--unpin'])).code).toBe(0);
    expect(profiles.readRegistry().claudePin).toBeUndefined();
    expect(update.notice('0.0.1', '2.1.341')).not.toMatch(/pinned/);
  });

  it('rejects a pin that is not an exact published version', async () => {
    npmInstalled('2.1.341');
    expect((await run(['--pin=latest'])).code).toBe(2);
    expect((await run(['--pin=1.0.0;id'])).code).toBe(2);
    expect((await run(['--pin=2.1.999'])).code).toBe(1);
    const old = await run(['--pin=2.1.100']);
    expect(old.code).toBe(1);
    expect(old.err).toMatch(/older than 2\.1\.140/);
    expect(profiles.readRegistry().claudePin).toBeUndefined();
  });

  it('native install runs claude install <version>', async () => {
    nativeInstalled('2.1.341');
    const r = await run(['--version=2.1.350']);
    expect(r.code).toBe(0);
    expect(installs()).toEqual(['claude install 2.1.350']);
    expect(r.out).toContain('2.1.341 → 2.1.350');
    expect(history()[0]).toMatchObject({ from: '2.1.341', to: '2.1.350', method: 'native' });
  });

  it('Homebrew: prints the command to run and exits non-zero', async () => {
    nativeInstalled('2.1.341', path.join(tmp, 'homebrew', 'Caskroom', 'claude-code', '2.1.341'));
    const r = await run(['--version=2.1.350']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Homebrew.*brew/);
    expect(installs()).toEqual([]);
    expect(fs.existsSync(historyFile())).toBe(false);
  });

  it('fails when the installer leaves another version in place', async () => {
    npmInstalled('2.1.341');
    const err = await install.update({ write: () => {}, version: '2.1.350', live: async () => [], view: async () => '2.1.350', npm: async () => ({ status: 0 }) }).catch((e) => e);
    expect(err.message).toMatch(/reports 2\.1\.341, not 2\.1\.350/);
  });

  it('library: the registry check and installer are injectable and get only the checked version', async () => {
    npmInstalled('2.1.341');
    const seen = [];
    const res = await install.update({
      write: () => {}, version: '2.1.350', live: async () => [],
      view: async (spec) => { seen.push(spec); return '2.1.350'; },
      npm: async (args) => {
        seen.push(args);
        const exe = path.join(root, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
        fs.writeFileSync(exe, '#!/bin/sh\necho "2.1.350 (Claude Code)"\n');
        return { status: 0 };
      },
    });
    expect(seen[0]).toBe('2.1.350');
    expect(seen[1].at(-1)).toBe('@anthropic-ai/claude-code@2.1.350');
    expect(res).toMatchObject({ ran: true, target: '2.1.350', after: '2.1.350' });
  });
});
