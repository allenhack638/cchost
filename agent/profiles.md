# Profiles

A profile is one Claude Code account: `~/.claude-profiles/<name>/`, started
with `cchost use <name>`. The account in `~/.claude` (plain `claude`) can be
named too; it then acts as a profile without moving anything.

## See them

```
cchost status --json          # everything, with suggested next steps
cchost list --json            # profiles only
cchost list <name> --json     # one profile in detail
```

## Add

```
cchost add <name> --dry-run --json                        # shares all 7 resources
cchost add <name> --private=projects,tools,config --dry-run --json
cchost add <name> --custom --base-url=<url> --dry-run --json   # custom endpoint
cchost add <name> --existing --dry-run --json             # name the ~/.claude account
```

Then the same without `--dry-run`. A subscription profile needs a login, a
custom endpoint profile needs a token. Both are the person's job:

- login: `! cchost use <name>`, then `/login`
- token: `! cchost token <name>` (hidden input)

Never pass `--token=` yourself.

## Start a session

`cchost use <name> [claude args...]` (or `cc <name>`). Arguments after the
name go to `claude` unchanged, e.g. `cchost use work --resume`.

## Rename

Renames a profile with its login (the macOS Keychain entry follows the new
path), plugin paths, pins and search index. Renaming the `~/.claude` account
only changes its name. It refuses while Claude runs on the profile.

```
cchost rename <old> <new> --dry-run --json
cchost rename <old> <new> --json
```

Show the plan first and apply after the person agrees. Pass on the `warn`
lines: shell aliases, exported `CLAUDE_CONFIG_DIR` and `.cchost` files that
still use the old name are not changed. Undo is `cchost rename <new> <old>`.

## Move or swap a login

Moves a Claude login (and its account details) to another subscription
profile, or swaps two. Useful when an account ended up in the wrong profile.

```
cchost login move <from> <to> --dry-run --json
cchost login swap <a> <b> --dry-run --json
cchost login move <from> <to> --yes --json   # only after the person agreed
```

Ask first, and ask the person to quit Claude on both profiles: it refuses
while Claude runs on either. `move` refuses a `<to>` that already has a login;
`--force` replaces it (ask first; the old one is kept in the backup). The
result has an undo line (`cchost restore <id>`). The person can also run it
themselves at a terminal, where it asks them to type a confirmation.

## Remove

Ask first. Removing deletes the profile's login, sessions and private
resources; shared content in `~/.claude` stays. For the existing account it
only forgets the name.

```
cchost remove <name> --dry-run --json
cchost remove <name> --yes --json            # only after the person agreed
```

If it refuses because of private content, explain what would be lost; add
`--force` only if they still want it gone.
