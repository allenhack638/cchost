# Changelog

All notable changes to `cchost` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- `cchost open` resumes a conversation under the profile signed in to the
  account that owns it. Claude Code now asks before another account resumes
  a conversation ("This session belongs to another account"), and history is
  shared across profiles, so picking the owner avoids that prompt.
- `cchost open --profile=<name>` and `cchost use <name> --resume <id>` print
  a note first when that profile's account doesn't own the conversation:
  Claude Code's copy starts from the last compaction, and the original stays
  with its account.
- `cchost doctor --verbose` notes when shared history spans several accounts.

### Security

- Requires a Node.js release with the December 2026 security fixes:
  22.24.0+, 24.24.0+ or 26.15.1+. Node 18 and 20 are end-of-life and no
  longer supported. `cchost doctor` warns when Node.js is missing the fixes.
- CI and the npm publish job always use the newest Node.js patch release
  instead of an older one cached on the runner.

## [0.10.1] - 2026-12-14

### Fixed

- Windows: config files shared by hard link (no Developer Mode) are now
  always recognised as shared. File ids are compared as 64-bit values, so
  large NTFS ids no longer make a shared file look private, or two different
  files look the same.
- Windows: a cchost change no longer fails when two cchost processes clean up
  the same leftover lock file at once.

## [0.10.0] - 2026-12-14

### Added

- `cchost login move <from> <to> [--force]` and `cchost login swap <a> <b>`
  move a Claude login, with its `oauthAccount` and org policy files, to
  another subscription profile, or swap two. Refused while Claude runs on
  either profile, for custom endpoint profiles, for logins split over
  Keychain overflow items, and (move) for a destination that has a login
  unless `--force`. The login is copied, read back and compared before the
  source is deleted, and the source is compared with its snapshot first; any
  difference or failure rolls every step back. Keychain writes go over
  `security -i` stdin (hex, lines over 4000 bytes refused). Asks for a typed
  confirmation (`--yes` for agents). Everything is backed up first; the
  backup holds the logins and expires after 7 days. On Linux and Windows the
  login is `<profile>/.credentials.json`. The web view previews only.
- `cchost rename <old> <new> [--dry-run] [--json]` renames a profile with
  its login. On macOS the Keychain login is copied to the new path's entry
  and read back before the folder is renamed, and the old entry is deleted
  last; logins split over overflow items are refused, and so is a leftover
  entry at the new path. Absolute paths in `plugins/installed_plugins.json`
  and `known_marketplaces.json` (Windows paths too), pins, the existing
  account's name and search index entries follow; the JSON files are backed
  up first. Refused while Claude runs on the profile. Any failure undoes
  every step. Lists `.cchost` files, shell startup lines (`~/.zshrc`,
  `~/.bashrc`, `config.fish`, read only) and an exported
  `CLAUDE_CONFIG_DIR` that still use the old name. `cc rename` runs cchost.
  Undo: `cchost rename <new> <old>`.
- `cchost doctor` warns when a folder renamed by `cchost rename` appears
  again (something started Claude with the old path).
- `cchost restore` puts back stored logins from a `login move|swap` backup
  (refused while Claude runs on that profile, Keychain or
  `.credentials.json`). It asks for a typed confirmation (`restore --yes` for
  agents) and is applied only from a terminal; the web view previews it.
  Every login is checked to fit before any is written, and a failure half-way
  undoes the steps already done (or names the backup that does).
- Tab completion: `cchost completion zsh|bash|fish|powershell` prints a small
  static script; the candidates (commands, subcommands, flags, flag values,
  profile names, backup ids for `restore`, folders for `repo` and
  `--project`) come from `cchost __complete`, which runs before anything else,
  reads only folder listings and the registry, writes nothing and prints
  nothing on stderr. Only `cchost` is registered, never `cc`. The scripts
  never eval or `compgen -W` what cchost prints, and only profile names made of
  letters, digits and `. _ @ + -` are offered, so a profile folder named like
  `$(cmd)` can't run anything on TAB. `cchost completion install [shell]`
  writes the script into a folder the shell loads by itself (zsh fpath folder
  under your home, bash-completion's user folder, fish's completions folder),
  only replaces its own file, and never edits an rc file.

- `cchost update claude --version=X.Y.Z|stable|latest` installs a chosen
  Claude Code version (checked in the npm registry first; going back needs
  `--force` or a yes; nothing below 2.1.140). `--rollback` reinstalls the
  version before cchost's last change, stepping back one change per run.
  `--pin=X` (2.1.140 or newer) holds Claude Code at a version (plain update stops there; the
  update notice and doctor say "pinned at X"), `--unpin` removes it. Every
  change is recorded in `~/.claude-profiles/.claude-versions.json` (0600, last
  20) before it runs, and dropped again if the installer fails or nothing
  changed. npm installs run `npm install -g ...@X`, the native
  install runs `claude install X`; Homebrew and winget get the command to run.

- `cchost repos` lists every folder Claude Code has been used in, by any
  profile: repo, worktree (under its main checkout), subfolder of a repo,
  folder, temp, missing or home (read-only), which profiles used it and when,
  and its local overrides. `cchost repo <path> [--profile=NAME]` shows each
  skill and plugin there with its user, team and local value and the one
  Claude uses, including a worktree's or subfolder's own local file, which the
  main checkout's overrides. Read-only.
- The web view's server can turn a folder's skills and plugins on or off
  (`/api/repos`, `/api/repo`, action `repo-set`). It writes only
  `skillOverrides` and `enabledPlugins` in the main checkout's
  `.claude/settings.local.json` (the git root's for a subfolder), refuses home,
  temp and linked folders, worktrees whose main checkout is home, and
  files Claude already ignores, asks first when git tracks the file, can add a
  new file to `.git/info/exclude`, and backs it up (`cchost restore <id>`).
- MCP servers per folder. `cchost repo` (and `--json`, `/api/repo`) lists
  the user, local, `.mcp.json` and plugin servers Claude would load there,
  each with a status: on, denied, denied-locked (by user, team or managed
  settings), disabled for project, tools hidden (`permissions.deny`), plugin
  off, waits for approval (a `.mcp.json` server not yet approved) or not
  allowed (outside `allowedMcpServers`). Only the public view of each server is shown: no env or header
  values, secret-looking args and URL parts masked. The Repos page has an MCP
  tab, and `repo-set` takes `{kind: "mcp", key, value: "off"|"inherit"}`: it
  adds or removes a `{serverName}` entry in `deniedMcpServers` of the folder's
  `settings.local.json`, so the server never starts there, for every profile.
  Other entries (`serverUrl`, `serverCommand`) are kept.
- A Repos page in the web view: search and filter folders (overrides, running
  now, used by a profile, missing), then set each skill and plugin for the
  folder next to the user and team values and the one Claude uses. Edits stay
  pending until you preview and apply them; a bulk "set shown to off" helps.
  Plugin skills sit under their plugin, locked. A committed
  `settings.local.json` is marked and needs a confirmation.
- `cchost doctor` warns when a settings file lets Claude update itself:
  sessions not started by cchost (cmux, plain claude, VS Code) run Claude's own
  updater against the same install. `cchost doctor --fix` (or Fix in the web
  view) sets `env.DISABLE_AUTOUPDATER="1"`, backed up first. A settings file
  that links outside `~/.claude*` (dotfiles, nix) is named but left alone.
  `cchost update claude` mentions it when it is missing.
- `cchost doctor` checks every settings file for a bad `skillOverrides`
  value, which makes Claude ignore the whole file.
- An "Accounts" doctor group: two profiles on one account, a login without
  account details or the reverse, `.claude.json` readable by others (safe fix:
  chmod 600), and Keychain logins no profile uses (info only, never deleted).
  The Keychain is read for attributes only, never the secret.
- `cchost doctor` notes a newer Claude Code from the update cache.
- `cchost update claude` skips wrappers such as cmux's claude shim and updates
  the real install; it says how many sessions keep the old version, and on
  Windows waits until none are running.
- `cchost doctor --verbose`.

### Removed

- The `cchost env` stub. It only pointed at `cchost add <profile> --custom`
  (endpoint setup) and `cchost list <profile>` (view it) since v0.3.1.
- The `cchost migrate` alias. Use `cchost copy`.

### Changed

- On macOS cchost runs `/usr/bin/security`, never a `security` found on
  PATH, since it now hands it stored logins.
- `cchost --help` is shorter and lists every command from one table; the
  note on the `cc` alias and the C compiler moved to `cchost help cc`.
- The npm package no longer ships `CHANGELOG.md`.
- Changes made from the CLI, `cchost doctor --fix` and the web view take one
  shared lock, and the web view applies one change at a time without blocking
  while it waits.
- Backups record what kind of thing each entry is and its file mode. Restore
  puts the mode back (never readable by others) and refuses backups from a
  newer cchost, links, removed profile folders and unknown
  entries before changing anything. Backups holding a secret are deleted
  after 7 days.
- `cchost doctor` prints only what needs a look plus a one-line summary, and
  no longer drops the Profiles, MCP, Agent and Search groups. A new `info`
  status marks things worth knowing that are not problems.

### Fixed

- `~/.cchost-backups` was readable by other users; it is now 0700, including
  existing folders.
- The web view answered every failed apply with HTTP 200. A preview that is
  out of date now gets 409 ("changed on disk, preview again") and keeps your
  pending change; other failures get their own error status.
- Two backups made in the same millisecond could share an id.

## [0.8.5] - 2026-11-22

### Fixed

- Claude Code going missing (`claude not found in PATH`) after its own update
  ran in several profiles at once. Claude Code started by cchost no longer
  updates itself; set `CCHOST_CLAUDE_AUTOUPDATE=1` to keep the old behaviour.
- `claude native binary not installed` after an npm update: npm 12 blocks the
  package's install script. `cchost update claude` allows it, and unpacks the
  program itself if it still did not run.

### Added

- `cchost update claude`: updates Claude Code once for every profile, one
  update at a time, and clears what an interrupted update left behind.
- `cchost doctor` spots an npm update of Claude Code that stopped halfway;
  `--fix` reinstalls it.
- The update notice also says when a newer Claude Code is out.

## [0.8.4] - 2026-11-16

### Changed

- `cchost add`, `link`, `unlink`, `copy` and `remove` print the same aligned
  per-resource lines as `--json` and the web view. `remove` shows what it will
  delete before asking for the name.
- `cchost link` over several profiles keeps going past a missing one and says
  how to share a profile's own copy (`--backup`).
- Internal cleanup: one code path per command for the terminal, `--json` and
  the web view; the CLI is split into `lib/cli/`; leaner comments.

## [0.8.3] - 2026-11-15

### Changed

- `cchost status` is laid out as a readable screen: aligned profile columns,
  login state in colour, shared MCP servers, pins, skills and doctor at a
  glance, and next steps written for people ("Log in to work: …").
- `cchost add` and `cchost remove` show `~/.claude-profiles/<name>` instead of
  the full absolute path.
- Shorter messages after naming the existing account and after MCP changes,
  so they fit on one line.

### Fixed

- `cchost list` showed custom-endpoint profiles as not logged in even after
  their token was set.

## [0.8.2] - 2026-11-15

### Added

- `cchost go` in a folder with no pin lists your accounts, opens the one you
  pick and offers to pin the folder, so next time it goes straight in. Scripts
  and agents keep the old behaviour.
- `cchost open` with no id lists the folder's recent conversations, from every
  account it may see; at a terminal pick one by number (Enter for the newest).
- `cchost status` lists pinned folders; the home screen says when the current
  folder isn't pinned.

### Changed

- Plain `cchost` shows a short home screen: version, your profiles, the pin
  for the current folder and the everyday commands. `cchost --help` keeps the
  full reference.
- `cchost find --profile` takes several accounts (`--profile=work,p1`); the web
  view's Find page picks accounts with toggles instead of a dropdown.
- Dropdowns in the web view match the text fields.
- `cchost find` output is easier to scan: matches highlighted, times like
  "2d ago", and the exact `cchost open <id>` to run next. The web view's Find
  page highlights matches too, shows relative dates, and `/` jumps to search
  from anywhere.

## [0.8.1] - 2026-11-15

### Fixed

- `cchost find` no longer matches Claude Code's compaction summaries, which
  recap a whole session and showed up as something you typed. Existing search
  indexes rebuild themselves on the next search.
- `cchost open` with an invalid id says so, instead of asking for more
  characters.

## [0.8.0] - 2026-11-15

### Added

- **Pinned folders.** `cchost pin <profile>` ties a folder and its subfolders
  to a profile; `cchost go` then launches that profile there. `cchost pins`,
  `cchost unpin` and `cchost which` list, remove and explain pins. A repo's
  one-line `.cchost` file is a suggestion that `go` confirms once. Pins are
  in the web view's Profiles page.
- **Find any conversation.** `cchost find <words>` searches what you typed and
  what Claude answered, across every account, and `cchost open <id>` resumes
  one in its folder under its account (`--fork` to branch). Searches are
  scoped to the current folder (and to the pinned account); `--global` needs a
  terminal. The web view gets a Find page. Tool output is never indexed.
- Doctor checks the search index's permissions.

## [0.7.0] - 2026-11-13

### Added

- **Set up by your AI agent.** Say *"Set up cchost for me"* to Claude Code or
  any agent. `cchost agent [topic]` prints guides written for agents, and two
  skills, `cchost-setup` and `cchost-manage`, point at them. Install the
  skills with `cchost skill install`, or as a Claude Code plugin from this
  repo's marketplace.
- **MCP servers across profiles.** `cchost mcp list|copy|remove|sync`, and an
  MCP servers view in `cchost ui`: every server against every profile, Copy
  and Remove with a preview, project-only servers included.
- **Shared MCP servers now load.** Profiles that share `mcp.json` (and your
  existing account) get the pool's servers written into their `.claude.json`.
  cchost tracks the copies it made and never touches servers you added.
- **Your existing account as a profile.** `cchost add <name> --existing`
  names the account plain `claude` uses. Nothing is moved or logged out;
  `cchost use <name>` runs it, and removing it only forgets the name.
- **`cchost status [--json]`**: everything at a glance with suggested next
  steps.
- **Backups and undo.** Every change to a JSON config file is saved first;
  `cchost backups`, `cchost restore <id>`, and Restore in the web view.
- **`cchost token <profile>`** sets an endpoint token with hidden input.
- **`--json` and `--dry-run` on every changing command**, `remove --yes`,
  `doctor --fix --dry-run`, and documented exit codes.
- Doctor checks for MCP sync, pool file permissions, the existing account's
  name, and the agent skills.

### Changed

- An endpoint profile can be created without a token
  (`--custom --base-url=URL`); set it with `cchost token`. `--token=` still
  works but warns that it stays in shell history.
- `cchost remove` without a terminal refuses unless `--yes` is given
  (piping the name in no longer works), so scripts and agents never hang on
  a prompt.
- `--reveal` only works when output goes to a terminal.
- Profiles created with `cchost add` get the pool's MCP servers right away.

### Fixed

- Folders starting with a dot in `~/.claude-profiles` (such as backups) were
  listed as profiles.

## [0.6.1] - 2026-11-08

### Added

- **`cchost link --backup` and "Share with backup".** Sharing a resource that
  has its own content no longer dead-ends: the profile's copy is renamed to
  `<name>.cchost-backup-<time>` and the resource is linked. Nothing is deleted
  or merged. A private copy that is still identical to `~/.claude/` is
  re-shared directly, so private → shared round trips just work.
- **Update notice.** A once-a-day background check against npm; the CLI
  prints one line after a command and the web view shows "Update to x.y.z"
  with a copy-the-command button. Off with `CCHOST_NO_UPDATE_CHECK=1`, in CI,
  or with `NO_UPDATE_NOTIFIER`.
- **Web view account menu.** The sidebar footer is now the account (avatar,
  user, session end) with a menu for theme and sign out.
- **New logo and favicon**: the pool hub, a shared centre linked to three
  profiles.

### Changed

- **Smoother sidebar.** Collapsing only narrows the column and fades labels;
  icons never move. Hover tooltips in the rail, `[` to toggle, and windows of
  1100px or less get the rail automatically without forgetting your choice.
- **Clearer legend.** Each state is shown as a miniature of its badge with a
  one-line meaning; Foreign link appears only when a profile has one.
- CI tests on Node 20, 22 and 24.

### Fixed

- Switching a group with private content to Shared left Apply disabled with
  "No changes needed"; it now says why and offers Share with backup.
- The sharing toggles, previews and panel no longer jump when you switch or
  cancel; a slow or superseded preview can no longer overwrite a newer one,
  and one group's toggle no longer cancels another group's preview.
- The Add profile hint showed `&lt;name&gt;` instead of `<name>`.
- A malformed path such as `//` returned a server error instead of 404.

## [0.6.0] - 2026-11-07

### Added

- **`cchost ui`: a local web view.** One page shows every profile, the state
  of its 7 resources, its login and endpoint, the shared pool and doctor
  results, and lets you add and remove profiles, share or unshare groups, copy
  from `~/.claude/` and apply doctor fixes. Every change is previewed per
  resource before it runs and reported step by step afterwards (Activity).
  Zero dependencies; served on `127.0.0.1` with a Host-header check, strict
  CSP, and no endpoint tokens ever sent to the page.
- **Web view sign-in, like rclone's web GUI.** `cchost ui` prints a username
  and a per-run random password and opens a one-time sign-in link; the browser
  gets an expiring HttpOnly session (`--session`, default 8h) and can sign
  out. `--user` / `--pass` set your own credentials. Failed sign-ins are
  rate-limited.
- **Fix doctor issues from the web view.** Per-issue Fix buttons with a
  preview; fixes that need `--force` in the CLI ask for confirmation; manual
  steps show a copyable command.
- **Web view polish.** Collapsible sidebar (remembered), share/private changes
  can be reverted before applying by clicking the current side again, and
  subtle motion (view and panel entrances, card hover, expanding Doctor
  groups) that switches off under reduced motion.

- **`cchost add <profile> --private[=projects,tools,config]`** creates a
  profile whose chosen resource groups (or all 7) start private and empty
  instead of shared. Nothing from `~/.claude/` is copied in, unlike
  `cchost unlink`. Works with `--custom`.
- **Private-by-choice record.** `add --private` and `cchost unlink` record
  private resources in `<profile>/.cc-private.json`; `cchost link` removes
  them. `cchost doctor` reports these as `private by choice` and `--fix` no
  longer re-shares an empty or absent private resource. Profiles without the
  file behave as before.

### Changed

- **`cc` passes compiler calls to the real C compiler.** When the legacy `cc`
  alias is run with anything other than a cchost command (`cc -c foo.c`,
  `cc --version`, …), it runs the next `cc` on `PATH` that isn't cchost, so
  `make`, `node-gyp`, and configure scripts work even when npm's bin directory
  comes before `/usr/bin`. cchost commands (`cc use work`) and bare `cc` are
  unchanged. Use `cchost --version` for cchost's own version.

### CI

- Releases now create the `vX.Y.Z` tag and GitHub Release (notes from this
  changelog) right after the npm publish. Actions updated to v7.

## [0.5.0] - 2026-11-07

### Added

- **`cchost` command.** The CLI now installs as both `cchost` (primary) and
  `cc` (legacy alias). `cc` is the system C compiler on macOS and Linux, so
  docs, help, and new scripts use `cchost`; the alias stays for backwards
  compatibility.
- **Inherited-auth warning.** `cchost use` now warns when `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, or `CLAUDE_CODE_OAUTH_TOKEN` is set in the shell for a
  subscription profile, because those variables can silently override the
  profile's login. It does not strip them.
- **Endpoint environment isolation.** Endpoint profiles now drop inherited
  `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, and
  `ANTHROPIC_BASE_URL` values the profile does not set itself, with a short
  notice listing what was removed.
- **macOS login visibility.** `cchost list` reports an inferred Keychain login
  as `true` instead of `false`, exposes `credentialSource` in `--json`, and
  `cchost doctor` explains that Keychain entries are namespaced by the profile's
  exact `CLAUDE_CONFIG_DIR` path.
- **See what a profile shares.** `cchost list <profile>` prints each of the 7
  resources as `shared`, `private`, `empty`, `missing`, or `foreign-link`;
  `--json` adds a `resources` object.
- **`--dry-run`** on `cchost link`, `unlink`, and `copy` prints what would
  change without touching the filesystem.
- **`cchost help sharing`**: a task-oriented guide to what is shared and how to
  make a resource private, share it again, or copy into a profile.

### Changed

- All README examples, help text, and error hints now use `cchost`.
- `cchost doctor` no longer reports `/usr/bin/cc` or a real C compiler
  (clang, gcc, ccache) as cchost; a `cc` entry counts only when it resolves to
  cchost, and the two shims from one install still count as one entry.
- README now separates **credential** isolation from the default shared pool.
  `projects/` (full session transcripts) and `settings.json` / `mcp.json`
  (code-executing config) are shared across profiles by default, and are
  documented as a privacy/security trade-off rather than as isolated state.

### Fixed

- `cchost link` reports a symlink that points outside `~/.claude/` as
  `foreign-link` instead of claiming it is already linked.
- `cchost doctor --fix` prints and uses the post-fix results; `--json --fix`
  is supported again and emits one post-fix JSON report (fix logs go to stderr).
- `cchost doctor` no longer warns that macOS subscription profiles may share
  one Keychain login; it explains that entries are namespaced by the exact
  profile path (renaming or moving a profile requires a new login), and stays
  silent when no profile uses a Keychain login.
- `cchost help migrate` prints command-specific help.
- `.cc-env.json` is created user-only; optional non-string fields are ignored
  instead of making the profile unusable.
- Help banner shows the version again, and `NO_COLOR` follows no-color.org
  (a non-empty value disables color; `NO_COLOR=""` leaves it enabled).

### Known limitations

- **macOS Keychain entries are keyed by the exact profile path.** Claude Code
  (verified with 2.1.319) stores each profile's OAuth token under a service
  name derived from the `CLAUDE_CONFIG_DIR` string, so renaming, moving, or copying a profile — or
  accessing it through a different path spelling or symlinked home — requires a
  fresh login. `cchost list` infers the login from `.claude.json`; it does not
  read the Keychain secret or verify that the token is still live.

## [0.4.4] - 2026-06-19

### Changed

- **macOS officially supported.** CI has been running the full test matrix on
  `macos-latest` since v0.4.0; documentation now reflects that. README, package
  description, and keywords updated. No code change — macOS users were already
  on a verified path, the claim was just stale.
- Sharper `package.json` description — leads with the value prop
  ("multi-account profile manager for Claude Code") instead of the implementation
  detail. Improves discoverability on `npm search` and the npm package page.
- README tagline added under the H1 ("nvm, but for your Claude Code accounts")
  and a platforms badge for at-a-glance OS support.

## [0.4.3] - 2026-06-07

### Fixed

- **`claude --resume` now finds older sessions after a v0.3 → v0.4 upgrade.**
  The v0.4 migration's `__legacy` collision rename was applied to
  `projects/` folders too, which hid their sessions from `claude --resume`
  (resume filters by cwd-encoded folder name; a `__legacy` suffix never
  matches a real cwd). Four changes:
  - `migrateLegacyPool` now merges `projects/<base>/` children into the
    existing canonical folder instead of renaming the directory.
    Skills/agents/commands keep the directory-level `__legacy` rename —
    only `projects/` changes.
  - Same-UUID session-file collisions during merge reissue a fresh UUID v4
    instead of appending `__legacy.jsonl`, so the file stays a valid Claude
    session filename. Paired `<uuid>/` sub-uuid dirs travel under the same
    new UUID.
  - `cc doctor` detects pre-existing `projects/<base>__legacy*` folders and
    `--fix` merges them into the canonical sibling (or renames the legacy
    folder in place if no sibling exists). Case-insensitive sibling lookup
    on Windows also collapses split `d--…` / `D--…` variants.
  - `cc doctor` also detects damaged `<uuid>__legacy*.jsonl` filenames left
    in `projects/` by earlier heal logic and `--fix` restores them to
    `<uuid>.jsonl` (or reissues a fresh UUID when the canonical name is
    taken).
- **Self-referencing legacy pool detection.** When `~/.claude/projects/` is
  a junction/symlink pointing into `~/.claude-shared/projects/`
  (a layout some pre-v0.4 setups produced), `migrateLegacyPool` aborts
  cleanly instead of treating it as a real migration — what would otherwise
  have moved every file onto itself and triggered the legacy-suffix path on
  every entry. `cc doctor` surfaces this case as a manual-cleanup warning
  instead of offering a self-move auto-fix.

## [0.4.2] - 2026-06-04

### Fixed

- ASCII banner on `cc help` no longer misaligns when the terminal is
  narrower than the banner width. Banner is now top-anchored and stable
  across PowerShell, cmd, bash, zsh, and fish.

## [0.4.1] - 2026-06-04

### Changed

- **Shared resources expanded from 4 to 7.** Profiles now also auto-link
  `mcp.json`, `settings.json`, and `CLAUDE.md` into `~/.claude/`, in addition
  to the four directories (`projects/`, `skills/`, `agents/`, `commands/`).
  MCP servers, user settings, and user-level memory are now visible to every
  profile by default — the trust boundary becomes clean: only the three
  credential files (`.credentials.json`, `.claude.json`, `.cc-env.json`) stay
  per-profile.
- **`cc copy` replaces `cc migrate`.** Same direction (`default → <profile>`),
  same `--force` flag — the verb just matches what the command actually does.
  `cc migrate` still works as a deprecation alias and forwards to `cc copy`
  with a one-line warning; it will be removed in a future version.
- **`cc link` / `cc unlink` accept `--config`** to target the three single
  files. The three groups now: `--projects`, `--tools`, `--config`. No flag
  still means all 7.
- **`cc unlink` is non-destructive.** Materializes the current pool content
  into a private directory or file as part of breaking the link, so the
  profile's view of that resource is preserved. Same-name collisions in the
  profile (if any) are kept untouched.
- **`cc link` refuses to overwrite private content.** If a profile's resource
  already has non-empty private content, `cc link` reports it as `refused`
  and leaves it alone (other resources still link). Move or remove the
  content manually, then re-run.
- **`cc remove` requires `--force` when private (unlinked) content exists.**
  Symlinked resources are still removed silently (the shared pool is
  untouched); private content prompts the user to acknowledge that its
  content is unique and will be lost.
- **`cc list` uses a single `--reveal` flag.** Drops `--reveal-email`;
  `--reveal` now shows both the API token (where applicable) and the full
  email. Email mask format also changed for stronger redaction:
  `allen@cyber.co.in` → `a*************.in` (first char + TLD only; the
  domain is no longer visible).
- **`cc list` "Shared" column is `N/7`.**

### Added

- `cc doctor` now backfills missing resource symlinks on existing profiles
  (e.g. v0.4.0 profiles that pre-date `mcp.json` / `settings.json` /
  `CLAUDE.md` sharing). Safe auto-fix when the resource is missing or empty;
  warning-only with manual guidance when private content exists.
- Windows file symlink fallback: when `fs.symlinkSync(..., 'file')` fails
  with EPERM/UNKNOWN (Developer Mode not enabled), `cc link` falls back to a
  hard link so editing-in-place still propagates between profiles. The
  fallback is noted in the link command output.

### Help

- Per-command help (`cc help <cmd>`) now spells out the 7 resources, the
  three flag groups, and what stays per-profile.

## [0.4.0] - 2026-06-04

### Changed (breaking)

- **`~/.claude/` is now the shared pool.** Every profile's `projects/`,
  `skills/`, `agents/`, `commands/` symlink directly into Claude Code's own
  default config dir. There is no longer a parallel `~/.claude-shared/` pool:
  the two locations are unified. A profile is now a credential set + a
  symlinked view onto the shared pool.
- **`cc add` auto-links all four artifact dirs.** New profiles ship with the
  symlinks in place, so a skill, agent, or command installed under any profile
  is immediately visible to every other profile. Bare `claude` (without
  `cc use`) sees the same set too — there is no profile-vs-bare split.
- **`cc link <profile>` and `cc unlink <profile>` accept `--tools` and
  `--projects` flags** to target a subset:
  - `--tools` → `skills/`, `agents/`, `commands/`
  - `--projects` → `projects/`
  - No flag → all four (current default behavior)
- **`cc list` "Shared" column expects `4/4`** as the steady state for v0.4
  profiles. `0/4`, `3/4`, etc. show profiles whose tool or project sharing has
  been turned off via `cc unlink --tools` / `--projects`.

### Removed

- **`cc migrate default shared` and `cc migrate shared <profile>`.** The shared
  pool was the destination of the first and the source of the second; with the
  pool unified into `~/.claude/`, both directions are no-ops. Use
  `cc link <profile>` / `cc unlink <profile>` to control sharing.

### Migration from 0.3.x

The v0.3 pool at `~/.claude-shared/` is folded into `~/.claude/` automatically
on the next `cc add` or `cc doctor --fix`. The migration:

- Moves every entry in `~/.claude-shared/{projects,skills,agents,commands}/`
  into the matching `~/.claude/<sub>/`, renaming on collision (existing
  `~/.claude/` content is never overwritten — duplicates get an `__legacy`
  suffix).
- Re-points any existing profile symlink that targets `~/.claude-shared/<sub>/`
  to `~/.claude/<sub>/`.
- Removes `~/.claude-shared/` once empty.

Idempotent and non-destructive — re-running is a no-op once the legacy dir is
gone. `cc doctor` surfaces an explicit warning while the legacy dir still
exists, with a `--fix` action that runs the migration.

## [0.3.2] - 2026-06-04

### Changed

- **`cc list` masks account emails by default.** Emails are shown as
  `i***@example.com` in both the table view and the per-profile detail view,
  including the `--json` output. Pass `--reveal-email` to print them in full.
  The list is now safe to paste in screenshots or issue reports.
- `--reveal-email` is rejected together with `--json` — same precedent as
  `--reveal`. Scripts that need the real address can read `.claude.json`
  directly.
- Token masking is unchanged: `--reveal` still works on `cc list <profile>`
  and `--reveal-email` does not affect it.

## [0.3.1] - 2026-05-19

### Changed

- **Custom API endpoints are now configured through `cc add`, not `cc env`.**
  The standalone `cc env` command (shipped in 0.3.0) is removed; endpoint
  configuration is folded into the profile-creation command:
  - `cc add <profile> --custom` — create a custom-endpoint profile via an
    interactive wizard; the token is never echoed.
  - `cc add <profile> --custom --base-url=URL --token=TOKEN [--model/--opus/--sonnet/--haiku/--subagent=NAME]`
    — non-interactive create.
  - Re-running `cc add <profile> --custom` on an existing endpoint profile
    edits it in place (wizard prefills current values; with flags, only the
    flags you pass are changed).
  - `cc add --custom` is atomic — cancelling the wizard leaves no profile
    behind.
- **Endpoint inspection moved to `cc list`.** `cc env show` is replaced by
  `cc list <profile>` — a per-profile detail view. `cc list <profile> --reveal`
  unmasks the API token; `cc list <profile> --json` emits it as an object
  (token always masked in JSON).

### Removed

- `cc env` and `cc env show` — superseded by `cc add --custom` and
  `cc list <profile>`.

### Notes

- A profile is still born subscription or endpoint and stays that way:
  `cc add --custom` refuses a profile that already has Anthropic OAuth
  credentials. `.cc-env.json` is still never migrated and never linked, and is
  still written with user-only file permissions.

## [0.3.0] - 2026-05-19

### Added

- **Per-profile custom API endpoints (`cc env`).** A profile can now route
  through any Anthropic-compatible third-party provider (Moonshot/Kimi,
  OpenRouter, Requesty, self-hosted vLLM, corporate proxies) instead of
  Anthropic's subscription OAuth.
  - `cc env <profile>` — interactive wizard; the token is never echoed.
  - `cc env <profile> --base-url=URL --token=TOKEN [--model/--opus/--sonnet/--haiku/--subagent=NAME]`
    — non-interactive create, or partial update on an existing endpoint profile.
  - `cc env <profile> show [--reveal]` — print the config; the token is masked
    by default, `--reveal` prints it in full.
- `cc use` injects the corresponding `ANTHROPIC_*` / `CLAUDE_CODE_*` env vars
  from `.cc-env.json` and prints a one-line endpoint + billing banner to stderr.
- `cc list` gained an `Endpoint` column (the endpoint host, or `subscription`).
- README section "Custom endpoints (Kimi, OpenRouter, etc.)" with a billing
  note and a worked Moonshot example.

### Security

- `.cc-env.json` holds a third-party API key. It is treated like
  `.credentials.json`: written with user-only file permissions, and never
  copied or linked by `cc migrate` / `cc link`.
- A profile is born OAuth or endpoint and stays that way — `cc env` refuses to
  run on a profile that already has Anthropic OAuth credentials.

### Notes

- Endpoint profiles bill through the third-party provider, not your Anthropic
  subscription.

## [0.2.1] - 2026-05-18

### Added

- `cc link` / `cc unlink` now operate on `projects/`, `skills/`, `agents/`,
  and `commands/` (previously `projects/` only), with per-directory
  partial-failure handling.
- `cc migrate` extended: `default → <profile>` also copies `mcp.json`,
  `settings.json`, and `CLAUDE.md`; `--force` overwrites instead of
  skip-on-collision.
- `cc list` reports shared state as `N/4`.
- README: migrate-vs-link artifact table.

## [0.2.0] - 2026-05-16

### Added

- `cc --version` / `cc -v` — prints the installed version.
- `cc doctor [--fix [--force]] [--json]` — environment, storage, and platform
  diagnostics with safe and confirmation-gated fixes.

### Removed

- The `cc add` alias-masking feature — Claude Code re-syncs account fields from
  the server on every launch, so masking was not worth shipping.

## [0.1.2] - 2026-05-15

### Changed

- `sessions/` dropped from `share`, `migrate`, and `cc list` — it is transient
  per-process state and must stay per-profile.
- Cross-platform claim narrowed to the verified scope (Windows and Linux).

[0.3.1]: https://github.com/allenhack638/cchost/releases/tag/v0.3.1
[0.3.0]: https://github.com/allenhack638/cchost/releases/tag/v0.3.0
[0.2.1]: https://github.com/allenhack638/cchost/releases/tag/v0.2.1
[0.2.0]: https://github.com/allenhack638/cchost/releases/tag/v0.2.0
[0.1.2]: https://github.com/allenhack638/cchost/releases/tag/v0.1.2
