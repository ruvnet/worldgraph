# ADR-207 — npm identity and MCP registrations for host configs

- **Status:** Accepted
- **Date:** 2026-11-13
- **Relates to:** GitHub issue ruvnet/worldgraph#3; ruvnet/metaharness#154
  (upstream generator); ADR-206 (RuLab capture playback, unrelated surface)

## Context

`package.json` publishes the npm package `worldgraphs`, exposing two bins
(`worldgraphs` and `worldgraph`), both pointing at `bin/cli.js`. The bare npm
name `worldgraph` is not ours. Several generated host files nevertheless
resolve the package by the bare name:

| File | Stale reference |
|---|---|
| `trust.json` | `"source": "npm:worldgraph"` |
| `.claude/settings.json` | `worldgraph@latest` (two entries: `worldgraph` and `code_index`), allow rules `Bash(npx worldgraph*)` and `mcp__code_index__*` |
| `.vscode/mcp.json` | `worldgraph@latest` in both `servers` and `mcpServers` |
| `.codex/config.toml`, `.opencode/opencode.json`, `.openclaw/openclaw.json` | `worldgraph@latest` |

`npx -y worldgraph@latest` therefore executes whatever a third party publishes
under that name, with the user's privileges, on every agent session start. That
is a supply-chain exposure, not a naming nit. `optional-mcps/worldgraph.json`
already uses a local `node bin/cli.js mcp start` and is unaffected.

Two further facts shape the decision:

- `bin/cli.js` implements `mcp start` (`bin/mcp-server.js`: bounded JSON-RPC
  over stdio, read-only planning and evidence tools). It does **not** implement
  `mcp index`; `argv[1] !== 'start'` returns exit code 2. The `code_index`
  registrations therefore point at a command that cannot work.
- `.harness/manifest.json` is generator provenance with per-file sha256. It is
  already stale (hashes for `bin/cli.js` and `package.json`, and its own
  `manifest.sha256`, do not match). Nothing in `bin/`, `src/`, or the tests
  reads it. The host files are not produced by any in-repo generator
  (`src/init.ts` only sets `HARNESS_NAME`); the upstream generator class is
  tracked in ruvnet/metaharness#154.

## Decision

1. **Distribution identity is `worldgraphs` wherever a package is resolved.**
   Host MCP registrations use `npx -y worldgraphs@latest mcp start`;
   `trust.json` uses `npm:worldgraphs`; the permission rule is
   `Bash(npx worldgraphs*)`.
2. **Internal identifiers stay `worldgraph`:** the MCP server key `worldgraph`,
   the tool prefix `mcp__worldgraph__*`, `HARNESS_NAME`, and
   `serverInfo.name`. These are local names, not package resolution, so
   renaming them would break existing permissions for no security gain.
3. **`mcp index` is not implemented.** Remove the `code_index` registration and
   the `mcp__code_index__*` allow rule rather than building an indexer. A new
   indexer is an unreviewed capability expansion and out of scope. The CLI
   keeps rejecting `mcp index` with a nonzero exit.
4. **Enforce with tests, not convention.**
   - A vitest host-matrix test parses every host config, asserts each
     worldgraph registration resolves `worldgraphs` and runs only
     `mcp start`, then spawns the server locally and performs an MCP
     `initialize` + `tools/list` handshake per host. The test substitutes
     `node bin/cli.js` for the `npx worldgraphs@latest` resolution so it never
     touches the network.
   - A repo-wide guard test fails on any `worldgraph@` or `npm:worldgraph"`
     occurrence in shipped files.
5. **`.harness/manifest.json` is left as-is.** It is stale provenance, not an
   integrity gate. Regenerating it through metaharness after #154 lands is the
   follow-up.

## Consequences

Positive:

- Removes execution of a foreign npm package from every host's MCP startup.
- Host configs are proven to start a working server, not merely to parse.
- Regressions (including a future generator re-emitting the bare name) fail CI.
- No new runtime capability is added.

Negative:

- The host-matrix test verifies the local substitution, not the real
  `npx worldgraphs@latest` resolution; the published package is only covered
  by release checks.
- Hand edits to generated host files may be overwritten when the upstream
  generator is re-run until #154 is fixed; the guard test will flag it.
- Users with the old `Bash(npx worldgraph*)` or `mcp__code_index__*` rules in
  personal settings keep dead rules; they are harmless but not cleaned up.
- The stale manifest continues to misreport provenance until regeneration.

## Alternatives considered

- **Implement `mcp index`.** Rejected: adds an unreviewed file-reading
  capability to fix a configuration bug. It can be proposed in its own ADR.
- **Keep the bare name `worldgraph`.** Rejected: it keeps the supply-chain
  exposure, and README.md ("Why `worldgraphs` (plural)?") states npm reserves the bare name.
- **Publish or claim `worldgraph` on npm.** Rejected as the fix: the name is
  not ours to take, a rename of the shipped package would break existing
  `worldgraphs` users, and a claim would still leave unpinned `@latest`
  resolution of a name we do not control today.

## Acceptance criteria (from issue #3)

- No shipped host config or trust file resolves the bare `worldgraph` npm
  package.
- Every registered MCP server command is one the CLI implements; `code_index`
  is removed or implemented.
- Each host config starts a server that completes an MCP `initialize` and
  `tools/list` handshake in an automated test.
- A guard test fails if the unowned package name reappears.
- Internal names (`worldgraph` server key, `mcp__worldgraph__*`) keep working.
