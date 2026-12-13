'use strict';

// `cchost completion <shell>` prints a small static script; the candidates
// come from `cchost __complete` (complete.js), so upgrading cchost never needs
// the script regenerated. Only `cchost` is registered: `cc` keeps the C
// compiler's completion. The scripts never eval or compgen -W what cchost
// prints. `completion install` writes only to a folder the shell loads by
// itself and never edits an rc file.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const errors = require('../errors');
const { SHELLS } = require('./commands');
const { parseArgs } = require('./term');

const MARKER = 'cchost completion';
const head = (shell) => `# ${MARKER} (${shell}) v1. Static: candidates come from \`cchost __complete\`.\n`;

const SHIMS = {
  zsh: () => `#compdef cchost
${head('zsh')}_cchost() {
  local -a lines spaced bare
  local line
  lines=("\${(@f)$(cchost __complete v1 --cword=$(( CURRENT - 1 )) --cur="\${words[CURRENT]}" -- "\${words[@]}" 2>/dev/null)}")
  for line in "\${lines[@]}"; do
    [[ -n $line ]] || continue
    if [[ $line == *[=/\\\\] ]]; then bare+=("$line"); else spaced+=("$line"); fi
  done
  (( \${#spaced} )) && compadd -Q -- "\${spaced[@]}"
  (( \${#bare} )) && compadd -Q -S '' -- "\${bare[@]}"
  return 0
}
if [[ \${zsh_eval_context[-1]} == loadautofunc ]]; then
  _cchost "$@"
else
  compdef _cchost cchost
fi
`,
  bash: () => `${head('bash')}_cchost() {
  local line
  COMPREPLY=()
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    case $line in
      *= | */ | *\\\\) COMPREPLY+=("$line") ;;
      *) COMPREPLY+=("$line ") ;;
    esac
  done < <(cchost __complete v1 --shell=bash --cword="$COMP_CWORD" --cur="\${COMP_WORDS[COMP_CWORD]}" -- "\${COMP_WORDS[@]}" 2>/dev/null)
  return 0
}
complete -o nospace -F _cchost cchost
`,
  fish: () => `${head('fish')}function __cchost_complete
    set -l words (commandline -opc)
    set -l cur (commandline -ct)
    cchost __complete v1 --cword=(count $words) --cur="$cur" -- $words 2>/dev/null
end
complete -c cchost -f -a '(__cchost_complete)'
`,
  powershell: () => `${head('powershell')}Register-ArgumentCompleter -Native -CommandName 'cchost', 'cchost.cmd', 'cchost.ps1' -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)
    $words = @($commandAst.CommandElements |
        Where-Object { $_.Extent.EndOffset -lt $cursorPosition } |
        ForEach-Object { $_.Extent.Text })
    if ($words.Count -eq 0) { return }
    $words[0] = 'cchost'
    & cchost __complete v1 "--cword=$($words.Count)" "--cur=$wordToComplete" -- @words 2>$null |
        ForEach-Object {
            [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
        }
}
`,
};

function shim(shell) {
  return SHIMS[shell]();
}

function checkShell(shell) {
  if (!SHELLS.includes(shell)) throw errors.usage(`Unknown shell "${shell}". Use zsh, bash, fish or powershell.`);
  return shell;
}

function detectShell(env = process.env) {
  const name = path.basename(env.SHELL || '').replace(/\.exe$/, '');
  if (SHELLS.includes(name)) return name;
  if (name === 'pwsh' || process.platform === 'win32') return 'powershell';
  return null;
}

const ZSH_BY_HAND = `By hand: mkdir -p ~/.zfunc && cchost completion zsh > ~/.zfunc/_cchost
then add this line to ~/.zshrc yourself, before compinit:
  fpath=(~/.zfunc $fpath)`;
const PS_LINE = `Add this line to your PowerShell profile ($PROFILE) yourself:
  cchost completion powershell | Out-String | Invoke-Expression`;

const HOWTO = {
  zsh: `zsh:  cchost completion install zsh
      writes _cchost into the first folder in your fpath under your home.
      ${ZSH_BY_HAND.replace(/\n/g, '\n      ')}`,
  bash: `bash: cchost completion install bash
      writes into ~/.local/share/bash-completion/completions (needs the
      bash-completion package). Or, for any bash, yourself:
        cchost completion bash > ~/.cchost-completion.bash
        and add to ~/.bashrc: . ~/.cchost-completion.bash`,
  fish: `fish: cchost completion install fish
      writes ~/.config/fish/completions/cchost.fish; fish loads it by itself.`,
  powershell: `PowerShell: ${PS_LINE.replace(/\n/g, '\n      ')}`,
};

function howto(shell) {
  const order = shell ? [shell, ...SHELLS.filter((s) => s !== shell)] : SHELLS;
  return [
    'Tab completion for cchost (the cc alias keeps your C compiler\'s completion).',
    'cchost never edits your shell startup files.',
    '',
    ...order.map((s) => HOWTO[s]),
    '',
    'Print a script: cchost completion zsh|bash|fish|powershell',
    '',
  ].join('\n');
}

function underHome(dir) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const d = real(dir);
  const h = real(os.homedir());
  return Boolean(d && h) && (d === h || d.startsWith(h + path.sep));
}

// zsh's fpath: $FPATH when exported, else ask an interactive zsh. Split on
// ';' on Windows, where ':' is part of a drive path.
function zshFpath(env = process.env) {
  if (typeof env.FPATH === 'string') return env.FPATH.split(path.delimiter).filter(Boolean);
  const r = spawnSync('zsh', ['-ic', 'print -rl -- $fpath'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 && r.stdout ? r.stdout.split('\n').map((l) => l.trim()).filter((l) => path.isAbsolute(l)) : [];
}

function writableDir(dir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function xdg(name, fallback) {
  const v = process.env[name];
  return v && path.isAbsolute(v) ? v : path.join(os.homedir(), ...fallback);
}

function installTarget(shell) {
  if (shell === 'fish') return path.join(xdg('XDG_CONFIG_HOME', ['.config']), 'fish', 'completions', 'cchost.fish');
  if (shell === 'bash') return path.join(xdg('XDG_DATA_HOME', ['.local', 'share']), 'bash-completion', 'completions', 'cchost');
  if (shell === 'zsh') {
    const dir = zshFpath().find((d) => underHome(d) && writableDir(d));
    if (!dir) throw errors.refused(`No folder in your zsh fpath is under your home and writable, so nothing was written.\n${ZSH_BY_HAND}`);
    return path.join(dir, '_cchost');
  }
  throw errors.refused(`PowerShell has no folder it loads completions from, so nothing was written.\n${PS_LINE}`);
}

function checkReplaceable(file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) throw errors.refused(`${file} is a link; not replacing it.`);
  if (!st.isFile()) throw errors.refused(`${file} is not a file; not replacing it.`);
  const top = fs.readFileSync(file, 'utf8').split('\n').slice(0, 2).join('\n');
  if (!top.includes(MARKER)) throw errors.refused(`${file} was not made by cchost; not replacing it.`);
}

function install(shell, { dryRun = false } = {}) {
  const file = installTarget(shell);
  checkReplaceable(file);
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, shim(shell), { mode: 0o644, flag: 'wx' });
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }
  return { shell, path: file, dryRun, written: !dryRun };
}

const AFTER = {
  zsh: 'Open a new terminal. If TAB still does nothing, run: rm -f ~/.zcompdump*; compinit',
  bash: 'Open a new terminal. This needs the bash-completion package (v2).',
  fish: 'Open a new terminal.',
};

async function cmdCompletion(rest) {
  const { flags, positional } = parseArgs(rest, 'completion');
  const [what, ...extra] = positional;
  const usage = 'Usage: cchost completion zsh|bash|fish|powershell\n       cchost completion install [zsh|bash|fish] [--dry-run] [--json]';
  if (!what) {
    if (extra.length) throw errors.usage(usage);
    process.stdout.write(howto(detectShell()));
    return 0;
  }
  if (what !== 'install') {
    if (extra.length) throw errors.usage(usage);
    process.stdout.write(shim(checkShell(what)));
    if (process.stdout.isTTY) process.stderr.write(`\n${howto(what)}`);
    return 0;
  }
  const json = flags.has('--json');
  const dryRun = flags.has('--dry-run');
  const shell = extra[0] || detectShell();
  let result;
  try {
    if (extra.length > 1) throw errors.usage(usage);
    if (!shell) throw errors.usage(`Could not tell your shell from $SHELL. ${usage}`);
    result = install(checkShell(shell), { dryRun });
  } catch (err) {
    if (!json) throw err;
    process.stdout.write(`${JSON.stringify({ ok: false, dryRun, shell: shell || null, error: err.message }, null, 2)}\n`);
    return err.exitCode || 1;
  }
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
  } else {
    process.stdout.write(`${result.dryRun ? 'Would write' : 'Wrote'} ${shell} completion: ${result.path}\n${AFTER[shell]}\n`);
  }
  return 0;
}

module.exports = { cmdCompletion, shim, install, detectShell, howto, MARKER };
