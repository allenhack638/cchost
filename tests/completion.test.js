import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import completion from '../lib/cli/completion.js';
import cli from '../lib/cli/index.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'cc.js');
const SHELLS = ['zsh', 'bash', 'fish', 'powershell'];
const WIN = process.platform === 'win32';

const has = (cmd) => !WIN && spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
const pwsh = ['pwsh', 'powershell'].find((p) => spawnSync(p, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }).status === 0);

let home;
let out;
let err;
const saved = {};
const ENV_KEYS = ['FPATH', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'SHELL'];

async function run(...args) {
  out = '';
  err = '';
  const code = await cli.run(args);
  return { code, out, err };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-completion-'));
  saved.homedir = os.homedir;
  os.homedir = () => home;
  saved.write = process.stdout.write;
  saved.err = process.stderr.write;
  saved.tty = process.stdout.isTTY;
  process.stdout.isTTY = false;
  process.stdout.write = (s) => { out += s; return true; };
  process.stderr.write = (s) => { err += s; return true; };
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
});

afterEach(() => {
  os.homedir = saved.homedir;
  process.stdout.write = saved.write;
  process.stderr.write = saved.err;
  process.stdout.isTTY = saved.tty;
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(home, { recursive: true, force: true });
});

describe('completion shims', () => {
  it('prints a shim per shell, marked as cchost\'s, for cchost only', async () => {
    for (const sh of SHELLS) {
      const r = await run('completion', sh);
      expect(r.code).toBe(0);
      expect(r.out).toBe(completion.shim(sh));
      expect(r.out.split('\n').slice(0, 2).join('\n')).toContain(completion.MARKER);
      expect(r.out).toContain('__complete v1');
      // Never compgen -W, never eval, never the `cc` alias.
      expect(r.out).not.toMatch(/compgen|\beval\b|Invoke-Expression/);
      expect(r.out).not.toMatch(/(^|[\s,'"])cc([\s,'".]|$)/m);
    }
    expect(completion.shim('zsh').startsWith('#compdef cchost\n')).toBe(true);
  });

  it('rejects an unknown shell', async () => {
    await expect(run('completion', 'tcsh')).rejects.toThrow(/zsh, bash, fish or powershell/);
  });

  it('with no shell, prints how to install for the current one and edits nothing', async () => {
    process.env.SHELL = '/bin/zsh';
    const r = await run('completion');
    expect(r.code).toBe(0);
    expect(r.out).toContain('cchost completion zsh');
    expect(r.out).toContain('cchost completion install');
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it.skipIf(!has('bash'))('bash shim parses (bash -n)', () => {
    const r = spawnSync('bash', ['-n'], { input: completion.shim('bash'), encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it.skipIf(!has('zsh'))('zsh shim parses (zsh -n)', () => {
    const r = spawnSync('zsh', ['-n'], { input: completion.shim('zsh'), encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it.skipIf(!has('fish'))('fish shim parses (fish -n)', () => {
    const r = spawnSync('fish', ['-n'], { input: completion.shim('fish'), encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it.skipIf(!pwsh)('PowerShell shim parses', () => {
    const f = path.join(home, 'c.ps1');
    fs.writeFileSync(f, completion.shim('powershell'));
    const script = `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${f.replace(/'/g, "''")}', [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { Write-Output $_.Message }; exit 1 }`;
    const r = spawnSync(pwsh, ['-NoProfile', '-Command', script], { encoding: 'utf8' });
    expect(r.stdout.trim()).toBe('');
    expect(r.status).toBe(0);
  });
});

// Run the real shims with a `cchost` on PATH, inside a temp HOME holding
// profiles whose names are shell code. Nothing may run.
describe.skipIf(WIN)('shims never execute what they complete', () => {
  let bin;
  let work;
  const fakeEnv = () => ({ PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, CCHOST_NO_UPDATE_CHECK: '1' });

  beforeEach(() => {
    bin = path.join(home, 'bin');
    work = path.join(home, 'work');
    fs.mkdirSync(bin);
    fs.mkdirSync(work);
    for (const n of ['alpha', '$(touch x)', '`touch y`', 'sp ace', "q'uote", 'dq"x']) fs.mkdirSync(path.join(home, '.claude-profiles', n), { recursive: true });
  });

  const realCchost = () => fs.writeFileSync(path.join(bin, 'cchost'), `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`, { mode: 0o755 });
  // A cchost that answers with shell code, to test the shim on its own.
  const hostileCchost = () => fs.writeFileSync(path.join(bin, 'cchost'), `#!/bin/sh\nprintf '%s\\n' 'ok' '$(touch x)' '\`touch y\`' 'a b' '*' '--flag=' 'folder\\'\n`, { mode: 0o755 });

  const bashRun = (words, cword) => spawnSync('bash', ['--norc', '--noprofile', '-c', `${completion.shim('bash')}
COMP_WORDS=(${words.map((w) => `'${w}'`).join(' ')}); COMP_CWORD=${cword}
_cchost; for c in "\${COMPREPLY[@]}"; do printf '[%s]\\n' "$c"; done
complete -p cchost; complete -p cc 2>/dev/null && echo CC-REGISTERED; true`], { cwd: work, env: fakeEnv(), encoding: 'utf8' });

  const zshRun = (words) => spawnSync('zsh', ['-f', '-c', `compadd() { local a; for a in "$@"; do print -r -- "[$a]"; done; }
compdef() { print -r -- "compdef $*"; }
${completion.shim('zsh')}
words=(${words.map((w) => `'${w}'`).join(' ')}); CURRENT=${words.length}
_cchost`], { cwd: work, env: fakeEnv(), encoding: 'utf8' });

  it.skipIf(!has('bash'))('bash: real candidates, odd profile names skipped, nothing runs, cc untouched', () => {
    realCchost();
    const r = bashRun(['cchost', 'use', ''], 2);
    expect(r.stdout).toContain('[alpha ]');
    expect(r.stdout).not.toMatch(/touch|sp ace|uote|dq/);
    expect(r.stdout).toContain('_cchost cchost');
    expect(r.stdout).not.toContain('CC-REGISTERED');
    expect(fs.readdirSync(work)).toEqual([]);
  });

  it.skipIf(!has('bash'))('bash: shell code in the output is kept as text', () => {
    hostileCchost();
    const r = bashRun(['cchost', ''], 1);
    expect(r.stdout).toContain('[$(touch x) ]');
    expect(r.stdout).toContain('[`touch y` ]');
    expect(r.stdout).toContain('[* ]');
    expect(r.stdout).toContain('[--flag=]');
    expect(r.stdout).toContain('[folder\\]');
    expect(fs.readdirSync(work)).toEqual([]);
  });

  it.skipIf(!has('bash'))('bash: a typed word with shell code is passed, not run', () => {
    realCchost();
    bashRun(['cchost', 'use', '$(touch x)'], 2);
    bashRun(['cchost', '`touch y`'], 1);
    expect(fs.readdirSync(work)).toEqual([]);
  });

  it.skipIf(!has('zsh'))('zsh: real candidates, nothing runs, registers cchost only', () => {
    realCchost();
    const r = zshRun(['cchost', 'use', '']);
    expect(r.stdout).toContain('[alpha]');
    expect(r.stdout).not.toMatch(/touch|sp ace|uote|dq/);
    expect(r.stdout).toContain('compdef _cchost cchost');
    expect(fs.readdirSync(work)).toEqual([]);
  });

  it.skipIf(!has('zsh'))('zsh: shell code in the output is kept as text', () => {
    hostileCchost();
    const r = zshRun(['cchost', '']);
    expect(r.stdout).toContain('[$(touch x)]');
    expect(r.stdout).toContain('[`touch y`]');
    expect(r.stdout).toContain('[-S]\n[]\n[--]\n[--flag=]\n[folder\\]\n');
    expect(fs.readdirSync(work)).toEqual([]);
  });

  it.skipIf(!has('fish'))('fish: real candidates, nothing runs', () => {
    realCchost();
    const r = spawnSync('fish', ['--no-config', '-c', `${completion.shim('fish')}\ncomplete -C 'cchost use '`], { cwd: work, env: fakeEnv(), encoding: 'utf8' });
    expect(r.stdout).toContain('alpha');
    expect(r.stdout).not.toMatch(/touch/);
    expect(fs.readdirSync(work)).toEqual([]);
  });
});

describe('completion install', () => {
  const read = (f) => fs.readFileSync(f, 'utf8');

  it('fish: writes into the folder fish loads by itself', async () => {
    const r = await run('completion', 'install', 'fish');
    expect(r.code).toBe(0);
    const f = path.join(home, '.config', 'fish', 'completions', 'cchost.fish');
    expect(read(f)).toBe(completion.shim('fish'));
    expect(r.out).toContain(f);
  });

  it('fish: honours XDG_CONFIG_HOME', async () => {
    process.env.XDG_CONFIG_HOME = path.join(home, 'cfg');
    await run('completion', 'install', 'fish');
    expect(read(path.join(home, 'cfg', 'fish', 'completions', 'cchost.fish'))).toBe(completion.shim('fish'));
  });

  it('bash: writes into bash-completion\'s user folder', async () => {
    const r = await run('completion', 'install', 'bash');
    expect(r.code).toBe(0);
    expect(read(path.join(home, '.local', 'share', 'bash-completion', 'completions', 'cchost'))).toBe(completion.shim('bash'));
  });

  it('zsh: writes into the first writable fpath folder under HOME', async () => {
    const ro = path.join(home, 'ro');
    const zf = path.join(home, '.zfunc');
    const zf2 = path.join(home, '.zfunc2');
    for (const d of [ro, zf, zf2]) fs.mkdirSync(d);
    fs.chmodSync(ro, 0o555);
    // Windows has no read-only folders by mode.
    process.env.FPATH = [path.join(os.tmpdir(), 'not-home-zsh'), path.join(home, 'missing'), ...(WIN ? [] : [ro]), zf, zf2].join(path.delimiter);
    try {
      const r = await run('completion', 'install', 'zsh', '--json');
      const data = JSON.parse(r.out);
      expect(data).toMatchObject({ ok: true, shell: 'zsh', path: path.join(zf, '_cchost'), written: true });
      expect(read(path.join(zf, '_cchost'))).toBe(completion.shim('zsh'));
      expect(fs.readdirSync(zf2)).toEqual([]);
    } finally {
      fs.chmodSync(ro, 0o755);
    }
  });

  it('zsh: with no writable fpath folder under HOME, prints what to do and writes nothing', async () => {
    process.env.FPATH = path.join(os.tmpdir(), 'not-home-zsh');
    await expect(run('completion', 'install', 'zsh')).rejects.toThrow(/fpath=\(~\/\.zfunc \$fpath\)/);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('--json reports a refusal as JSON on stdout', async () => {
    const r = await run('completion', 'install', 'powershell', '--json');
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, dryRun: false, shell: 'powershell', error: expect.stringMatching(/\$PROFILE/) });
    const f = path.join(home, '.config', 'fish', 'completions', 'cchost.fish');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'mine\n');
    const r2 = await run('completion', 'install', 'fish', '--dry-run', '--json');
    expect(r2.code).toBe(1);
    expect(JSON.parse(r2.out)).toMatchObject({ ok: false, dryRun: true, error: expect.stringMatching(/not made by cchost/) });
    await expect(run('completion', 'install', 'tcsh', '--json')).resolves.toMatchObject({ code: 2 });
    expect(JSON.parse(out)).toMatchObject({ ok: false });
  });

  it('powershell: prints the line for $PROFILE and writes nothing', async () => {
    await expect(run('completion', 'install', 'powershell')).rejects.toThrow(/\$PROFILE/);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('uses $SHELL when no shell is given', async () => {
    process.env.SHELL = '/usr/local/bin/fish';
    await run('completion', 'install');
    expect(fs.existsSync(path.join(home, '.config', 'fish', 'completions', 'cchost.fish'))).toBe(true);
  });

  it('--dry-run writes nothing', async () => {
    const r = await run('completion', 'install', 'bash', '--dry-run', '--json');
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, dryRun: true, written: false });
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('replaces its own file but never someone else\'s, nor a link', async () => {
    const f = path.join(home, '.config', 'fish', 'completions', 'cchost.fish');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `# ${completion.MARKER} (fish) v0\nold\n`);
    await run('completion', 'install', 'fish');
    expect(read(f)).toBe(completion.shim('fish'));
    fs.writeFileSync(f, 'complete -c cchost -a mine\n');
    await expect(run('completion', 'install', 'fish')).rejects.toThrow(/not made by cchost/);
    expect(read(f)).toBe('complete -c cchost -a mine\n');
    if (!WIN) {
      fs.rmSync(f);
      const target = path.join(home, 'elsewhere');
      fs.writeFileSync(target, `# ${completion.MARKER} (fish) v0\n`);
      fs.symlinkSync(target, f);
      await expect(run('completion', 'install', 'fish')).rejects.toThrow(/link/);
      expect(read(target)).toBe(`# ${completion.MARKER} (fish) v0\n`);
    }
  });

  it('never creates or edits a shell rc file', async () => {
    process.env.FPATH = path.join(home, '.zfunc');
    fs.mkdirSync(path.join(home, '.zfunc'));
    for (const sh of ['zsh', 'bash', 'fish']) await run('completion', 'install', sh);
    for (const rc of ['.zshrc', '.bashrc', '.bash_profile', '.profile', '.zprofile', '.zshenv']) expect(fs.existsSync(path.join(home, rc)), rc).toBe(false);
    expect(fs.existsSync(path.join(home, '.config', 'fish', 'config.fish'))).toBe(false);
  });
});

it('cchost completion prints through bin/cc.js', () => {
  const r = spawnSync(process.execPath, [BIN, 'completion', 'bash'], { env: { ...process.env, HOME: home, USERPROFILE: home, CCHOST_NO_UPDATE_CHECK: '1' }, encoding: 'utf8' });
  expect(r.status).toBe(0);
  expect(r.stdout).toBe(completion.shim('bash'));
});
