'use strict';

// The one list of cchost commands. Dispatch, flag parsing, --help, the `cc`
// forwarding list and the agent guide checks all read it. Keep it free of
// requires: `cc` loads it before deciding whether to run the C compiler.
//
// flags: null = arguments go through unparsed. Flag kinds: 'bool' (--x),
// 'value' (--x=V), 'either'. subs: per-subcommand flags.

const B = 'bool';
const V = 'value';
const JSON_ = { '--json': B };
const DRY = { '--dry-run': B, '--json': B };
const GROUPS = { '--projects': B, '--tools': B, '--config': B };
const ENDPOINT = { '--base-url': V, '--token': V, '--model': V, '--opus': V, '--sonnet': V, '--haiku': V, '--subagent': V };
const MCP_TARGET = { '--scope': V, '--project': V };

const COMMANDS = [
  { name: 'status', module: './status', fn: 'cmdStatus', flags: JSON_,
    usage: 'status [--json]', summary: 'Everything at a glance, with next steps' },
  { name: 'add', module: './profiles', fn: 'cmdAdd',
    flags: { '--existing': B, '--private': 'either', '--custom': B, ...ENDPOINT, ...DRY },
    usage: 'add <profile> [--private] [--custom]', summary: 'Create a profile (--existing: name your current one)' },
  { name: 'use', module: './launch', fn: 'cmdUse', flags: null,
    usage: 'use <profile> [...args]', summary: 'Launch Claude under a profile' },
  { name: 'go', module: './launch', fn: 'cmdGo', flags: null, help: 'pin',
    usage: 'go [...args]', summary: 'Launch Claude under the profile pinned here' },
  { name: 'pin', module: './search', fn: 'cmdPin', flags: { '--path': V, ...DRY },
    usage: 'pin <profile> | unpin | pins | which', summary: 'Pin folders to profiles' },
  { name: 'unpin', module: './search', fn: 'cmdUnpin', flags: { '--path': V, ...DRY }, help: 'pin', hidden: true },
  { name: 'pins', module: './search', fn: 'cmdPins', flags: JSON_, help: 'pin', hidden: true },
  { name: 'which', module: './search', fn: 'cmdWhich', flags: JSON_, help: 'pin', hidden: true },
  { name: 'find', module: './search', fn: 'cmdFind',
    flags: { '--global': B, '--since': V, '-n': V, '--profile': V, '--project': V, ...JSON_ },
    usage: 'find <words...> [--global]', summary: 'Search your conversations, every account' },
  { name: 'open', module: './search', fn: 'cmdOpen', help: 'find',
    flags: { '--fork': B, '--global': B, '--profile': V, '--cwd': V },
    usage: 'open <id> [--fork]', summary: 'Resume a conversation found with find' },
  { name: 'index', module: './search', fn: 'cmdIndex', flags: { '--global': B, ...JSON_ }, help: 'find', hidden: true },
  { name: 'list', module: './profiles', fn: 'cmdList', flags: { '--reveal': B, ...JSON_ },
    usage: 'list [<profile>] [--json]', summary: 'List profiles, or show one in detail' },
  { name: 'link', module: './profiles', fn: 'cmdLink', flags: { ...GROUPS, '--backup': B, ...DRY },
    usage: 'link <profile>... [--tools ...]', summary: 'Share a profile\'s resources with ~/.claude/' },
  { name: 'unlink', module: './profiles', fn: 'cmdUnlink', flags: { ...GROUPS, ...DRY },
    usage: 'unlink <profile> [--config ...]', summary: 'Make a profile\'s resources private again' },
  { name: 'copy', module: './profiles', fn: 'cmdCopy', flags: { '--force': B, ...DRY },
    usage: 'copy default <profile> [--force]', summary: 'Copy ~/.claude/ content into a private profile' },
  { name: 'remove', module: './profiles', fn: 'cmdRemove', flags: { '--force': B, '--yes': B, ...DRY },
    usage: 'remove <profile> [--force]', summary: 'Delete a profile and all its data' },
  { name: 'rename', module: './rename', fn: 'cmdRename', flags: DRY,
    usage: 'rename <old> <new>', summary: 'Rename a profile, with its login' },
  { name: 'login', module: './login', fn: 'cmdLogin',
    subs: {
      move: { '--force': B, '--yes': B, ...DRY },
      swap: { '--yes': B, ...DRY },
    },
    usage: 'login move <from> <to> | swap <a> <b>', summary: 'Move a Claude login to another profile, or swap two' },
  { name: 'token', module: './profiles', fn: 'cmdToken', flags: { '--stdin': B },
    usage: 'token <profile>', summary: 'Set a custom endpoint\'s token (hidden input)' },
  { name: 'doctor', module: './status', fn: 'cmdDoctor', flags: { '--fix': B, '--force': B, '--verbose': B, ...DRY },
    usage: 'doctor [--fix] [--verbose]', summary: 'Find and fix problems' },
  { name: 'mcp', module: './mcp', fn: 'cmdMcp',
    subs: {
      list: JSON_,
      copy: { '--server': V, ...MCP_TARGET, '--force': B, ...DRY },
      remove: { ...MCP_TARGET, ...DRY },
      sync: DRY,
    },
    usage: 'mcp list|copy|remove|sync ...', summary: 'MCP servers across profiles' },
  { name: 'repos', module: './repos', fn: 'cmdRepos', flags: JSON_,
    usage: 'repos | repo <path> [--profile=p]', summary: 'Folders Claude has used; skills, plugins and MCP servers in each' },
  { name: 'repo', module: './repos', fn: 'cmdRepo', flags: { '--profile': V, ...JSON_ }, help: 'repos', hidden: true },
  { name: 'backups', module: './status', fn: 'cmdBackups', flags: JSON_,
    usage: 'backups | restore <id>', summary: 'List and undo cchost\'s changes to config files' },
  { name: 'restore', module: './status', fn: 'cmdRestore', flags: { '--yes': B, ...DRY }, hidden: true },
  { name: 'update', module: './status', fn: 'cmdUpdate',
    flags: { '--version': V, '--rollback': B, '--pin': V, '--unpin': B, '--force': B, ...DRY },
    usage: 'update claude [--version=X|--rollback|--pin=X]', summary: 'Update Claude Code safely, once for all profiles' },
  { name: 'ui', module: './status', fn: 'cmdUi',
    flags: { '--port': V, '--no-open': B, '--user': V, '--pass': V, '--session': V },
    usage: 'ui [--port=N] [--no-open]', summary: 'Open the web view' },
  { name: 'agent', module: './status', fn: 'cmdAgent', flags: {},
    usage: 'agent [topic]', summary: 'Guides for AI agents driving cchost' },
  { name: 'skill', aliases: ['skills'], module: './status', fn: 'cmdSkill',
    subs: { install: { '--profile': V, ...DRY }, status: JSON_ },
    usage: 'skill install [--dry-run]', summary: 'Install the cchost skills for Claude Code' },
  { name: 'help', module: './help', fn: 'cmdHelp', flags: {}, hidden: true },
];

const BY_NAME = new Map();
for (const c of COMMANDS) for (const n of [c.name, ...(c.aliases || [])]) BY_NAME.set(n, c);

function find(name) {
  return BY_NAME.get(name) || null;
}

// Every word that names a command, aliases included.
function names() {
  return [...BY_NAME.keys()];
}

// 'doctor' or 'mcp copy' -> { flags, values } for parseArgs.
function spec(key) {
  const [name, sub] = key.split(' ');
  const cmd = find(name);
  const table = cmd && (sub ? cmd.subs && cmd.subs[sub] : !cmd.subs && cmd.flags);
  if (!table) throw new Error(`No flag table for "${key}"`);
  const entries = Object.entries(table);
  return {
    flags: entries.filter(([, k]) => k !== V).map(([f]) => f),
    values: entries.filter(([, k]) => k !== B).map(([f]) => f),
  };
}

// Every flag a command accepts, across its subcommands. null = unparsed.
function allFlags(cmd) {
  if (cmd.subs) return [...new Set(Object.values(cmd.subs).flatMap(Object.keys))];
  return cmd.flags ? Object.keys(cmd.flags) : null;
}

module.exports = { COMMANDS, find, names, spec, allFlags };
