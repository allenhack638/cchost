# Folders, skills and plugins

`cchost repos` lists every folder Claude Code has been used in, by any
profile. `cchost repo` shows which skills, plugins and MCP servers Claude loads in one
folder, and from which settings file each value comes. Both only read.

## See them

```
cchost repos --json                          # every folder: kind, profiles, last used, overrides
cchost repo <path> --json                    # one folder, as the profile that used it last
cchost repo <path> --profile=<name> --json   # as another profile
```

Kinds: `repo`, `worktree` (listed under its main checkout), `subfolder` (of a
repo), `folder`, `temp`,
`missing`, and `home`. Home is read-only: its `.claude/settings.local.json`
is the person's user settings for every folder.

## Reading the result

- Skills are keyed by **folder name** (`key`); `label` is the name Claude
  shows. Each one has `values.user`, `values.project` (the team's committed
  `.claude/settings.json`), `values.local` (the main checkout's
  `.claude/settings.local.json`), `values.own` (a worktree's or subfolder's
  own local file), and `effective`: local beats own beats project beats user.
- Plugin skills (`scope: "plugin"`) follow their plugin's switch and are
  `locked`; only the whole plugin can be turned off.
- `files.local.error` means Claude ignores that whole file, its permission
  rules included. Tell the person; do not edit it yourself.
- In a worktree or subfolder, `repo.main` is the main checkout (or git root);
  its `settings.local.json` applies there too and wins over the folder's own.
- `mcp` lists each MCP server by `key` (plugin servers are
  `plugin:<plugin>:<server>`), its `scope` (local, project, user, plugin),
  a public view (transport, command, masked args and URL, env and header
  key names only) and `status`: `on`, `denied` (this folder), `denied-locked`
  (user, team or managed settings; can't be undone here),
  `disabled-for-project`, `tools-hidden`, `plugin-off`, `pending-approval`
  (a `.mcp.json` server not yet approved; Claude asks at start) or
  `not-allowed` (outside `allowedMcpServers`; locked).
