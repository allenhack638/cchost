# cchost

> **nvm, but for your Claude Code accounts.** Works on Windows, Linux, and macOS — see [Platform notes](https://github.com/allenhack638/cchost/blob/master/docs/platforms.md) for macOS credential-storage caveats.

[![npm version](https://img.shields.io/npm/v/cchost.svg)](https://www.npmjs.com/package/cchost)
[![CI](https://github.com/allenhack638/cchost/actions/workflows/ci.yml/badge.svg)](https://github.com/allenhack638/cchost/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/cchost.svg)](./LICENSE)
[![node](https://img.shields.io/node/v/cchost.svg)](https://nodejs.org)
[![platforms](https://img.shields.io/badge/platforms-windows%20%7C%20linux%20%7C%20macos-blue)](#install)

<p align="center">
  <img src="https://raw.githubusercontent.com/allenhack638/cchost/master/docs/demo.png" alt="cchost CLI — cchost list showing masked emails and shared resource counts" width="100%">
</p>

`cchost` is a multi-account profile manager for [Claude Code](https://code.claude.com).

- **Isolated credentials** — each profile is a complete `CLAUDE_CONFIG_DIR` with its own login, endpoint, and credential files. Credentials are never copied between profiles (on macOS, see [Platform notes](https://github.com/allenhack638/cchost/blob/master/docs/platforms.md) for Keychain caveats). Switch with `cchost use <name>`.
- **Shared tooling and history by default** — `skills/`, `agents/`, `commands/`, `projects/`, and the config files (`mcp.json`, `settings.json`, `CLAUDE.md`) link across all profiles. That includes session transcripts and code-executing config; see [Sharing model](https://github.com/allenhack638/cchost/blob/master/docs/sharing.md) before using profiles for separated trust boundaries.
- **Custom endpoints** — route a profile through any Anthropic-compatible API (Moonshot, OpenRouter, self-hosted vLLM, corporate proxies) instead of Anthropic OAuth.
- **MCP servers across profiles** — see which profile has which server, copy them between profiles, or put them in the pool so every profile gets them.
- **Set up by your AI agent** — install cchost, then tell Claude Code (or any agent) *"Set up cchost for me"*.
- **Zero runtime dependencies** — single Node CLI on your `PATH`. Identical behavior across PowerShell, cmd, bash, zsh, and fish.

## Install

```
npm install -g cchost
```

Requires Node.js 22.24+, 24.24+ or 26.15.1+ and Claude Code 2.1.140+ (`curl -fsSL https://claude.ai/install.sh | bash`, or `npm install -g @anthropic-ai/claude-code`).

`cchost` is the primary command. The same binary is also installed as `cc` for
backwards compatibility. Because `cc` is also the C compiler on macOS and
Linux, `cc` only acts as cchost for cchost commands (`cc use work`, `cc list`,
…); anything else (`cc -c foo.c`, `cc --version`) is passed to the real
compiler further down `PATH`, so builds keep working. Prefer `cchost` in
scripts and daily use; `cchost --version` prints cchost's version.

## Set up with your AI agent

After installing, open Claude Code (or Codex, Cursor, …) and say:

> Set up cchost for me. Run `cchost agent setup` and follow it.

The agent reads your current state, asks what to call your existing account
and which other accounts you want, shows one preview of every change, and
applies it only after you agree. Logins and API tokens stay with you: it asks
you to run `! cchost use <profile>` then `/login`, or `! cchost token <profile>`.

To give Claude Code the cchost skills permanently:

```bash
cchost skill install                                   # into ~/.claude/skills
# or, as a Claude Code plugin:
/plugin install cchost --marketplace allenhack638/cchost
```

There are two skills: `cchost-setup` (first-time setup) and `cchost-manage`
(everything after). Both stay small and read `cchost agent <topic>` from the
installed cchost, so they always match its version.

## Quickstart

```bash
cchost add personal --existing  # name the account plain `claude` already uses
cchost add work             # create a profile
cchost use work             # launch Claude under it (prompts for login on first run)
cchost use work --resume    # resume the last conversation
cchost list                 # see all profiles
cchost remove old-profile   # delete a profile
cchost mcp copy work pool   # share work's MCP servers with every profile
cchost status               # everything at a glance, with next steps
cchost ui                   # see and change everything in your browser
```

## Commands

| Command | What it does |
| --- | --- |
| `cchost status [--json]` | Everything at a glance, with next steps |
| `cchost add <profile> [--private] [--custom]` | Create a profile (--existing: name your current one) |
| `cchost use <profile> [...args]` | Launch Claude under a profile |
| `cchost go [...args]` | Launch Claude under the profile pinned here |
| `cchost pin <profile> \| unpin \| pins \| which` | Pin folders to profiles |
| `cchost find <words...> [--global]` | Search your conversations, every account |
| `cchost open <id> [--fork]` | Resume a conversation found with find |
| `cchost list [<profile>] [--json]` | List profiles, or show one in detail |
| `cchost link <profile>... [--tools ...]` | Share a profile's resources with ~/.claude/ |
| `cchost unlink <profile> [--config ...]` | Make a profile's resources private again |
| `cchost copy default <profile> [--force]` | Copy ~/.claude/ content into a private profile |
| `cchost remove <profile> [--force]` | Delete a profile and all its data |
| `cchost rename <old> <new>` | Rename a profile, with its login |
| `cchost login move <from> <to> \| swap <a> <b>` | Move a Claude login to another profile, or swap two |
| `cchost token <profile>` | Set a custom endpoint's token (hidden input) |
| `cchost doctor [--fix] [--verbose]` | Find and fix problems |
| `cchost mcp list\|copy\|remove\|sync ...` | MCP servers across profiles |
| `cchost repos \| repo <path> [--profile=p]` | Folders Claude has used; skills, plugins and MCP servers in each |
| `cchost backups \| restore <id>` | List and undo cchost's changes to config files |
| `cchost update claude [--version=X\|--rollback\|--pin=X]` | Update Claude Code safely, once for all profiles |
| `cchost ui [--port=N] [--no-open]` | Open the web view |
| `cchost agent [topic]` | Guides for AI agents driving cchost |
| `cchost skill install [--dry-run]` | Install the cchost skills for Claude Code |
| `cchost completion zsh\|bash\|fish\|powershell` | Tab completion for cchost (not for cc) |

Every command that changes something takes `--dry-run` (preview, change nothing) and `--json` (machine-readable). Exit codes: 0 ok, 1 refused or failed, 2 bad usage.

## Docs

- [Web view and per-repo skills, plugins and MCP](https://github.com/allenhack638/cchost/blob/master/docs/web-view.md)
- [Sharing model](https://github.com/allenhack638/cchost/blob/master/docs/sharing.md)
- [MCP servers and backups](https://github.com/allenhack638/cchost/blob/master/docs/mcp.md)
- [Pinned folders](https://github.com/allenhack638/cchost/blob/master/docs/pins.md)
- [Find any conversation](https://github.com/allenhack638/cchost/blob/master/docs/find.md)
- [Custom endpoints](https://github.com/allenhack638/cchost/blob/master/docs/endpoints.md)
- [Accounts: rename, login move and swap](https://github.com/allenhack638/cchost/blob/master/docs/accounts.md)
- [Updating Claude Code and cchost](https://github.com/allenhack638/cchost/blob/master/docs/update.md)
- [Tab completion](https://github.com/allenhack638/cchost/blob/master/docs/completion.md)
- [Platform notes](https://github.com/allenhack638/cchost/blob/master/docs/platforms.md)
- [Security](https://github.com/allenhack638/cchost/blob/master/docs/security.md)
- [Troubleshooting](https://github.com/allenhack638/cchost/blob/master/docs/troubleshooting.md)

## License

MIT
