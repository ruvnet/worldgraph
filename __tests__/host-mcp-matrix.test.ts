// Host-config matrix for GitHub issue #3 (ADR-210): every shipped host config
// must resolve the owned npm package and start a working MCP server.
import { describe, it, expect } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../bin/cli.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OWNED = 'worldgraphs';

interface Registration { name: string; command: string; args: string[] }

const readText = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const readJson = (rel: string) => JSON.parse(readText(rel));

function fromObjectMap(map: Record<string, { command: string; args?: string[] }>): Registration[] {
  return Object.entries(map ?? {}).map(([name, v]) => ({ name, command: v.command, args: v.args ?? [] }));
}

/** Tiny parser: `[mcp_servers.<name>]` tables, `command = "..."`, `args = [...]`. */
function parseCodexToml(text: string): Registration[] {
  const out: Registration[] = [];
  let cur: Registration | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const table = line.match(/^\[mcp_servers\.([^\].]+)\]$/);
    if (table) { cur = { name: table[1].replace(/^"|"$/g, ''), command: '', args: [] }; out.push(cur); continue; }
    if (line.startsWith('[')) { cur = null; continue; }
    if (!cur) continue;
    const cmd = line.match(/^command\s*=\s*"([^"]*)"/);
    if (cmd) cur.command = cmd[1];
    const args = line.match(/^args\s*=\s*\[(.*)\]\s*$/);
    if (args) cur.args = [...args[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  }
  return out;
}

const HOSTS: { host: string; load: () => Registration[] }[] = [
  { host: '.claude/settings.json', load: () => fromObjectMap(readJson('.claude/settings.json').mcpServers) },
  { host: '.vscode/mcp.json (servers)', load: () => fromObjectMap(readJson('.vscode/mcp.json').servers) },
  { host: '.vscode/mcp.json (mcpServers)', load: () => fromObjectMap(readJson('.vscode/mcp.json').mcpServers) },
  { host: '.codex/config.toml', load: () => parseCodexToml(readText('.codex/config.toml')) },
  {
    host: '.opencode/opencode.json',
    load: () =>
      Object.entries(readJson('.opencode/opencode.json').mcp ?? {}).map(([name, v]: [string, any]) => ({
        name, command: v.command[0], args: v.command.slice(1),
      })),
  },
  { host: '.openclaw/openclaw.json', load: () => fromObjectMap(readJson('.openclaw/openclaw.json').mcp?.servers) },
  { host: 'optional-mcps/worldgraph.json', load: () => fromObjectMap(readJson('optional-mcps/worldgraph.json')) },
];

/** Strip `-y`/`--yes` flags and return [package spec, rest]. */
function npxParts(args: string[]) {
  const rest = args.filter((a) => a !== '-y' && a !== '--yes');
  return { spec: rest[0], rest: rest.slice(1) };
}

/** Map a registration to a local, network-free process. */
function toLocal(reg: Registration): { cmd: string; args: string[] } {
  if (reg.command === 'npx') {
    const { rest } = npxParts(reg.args);
    return { cmd: process.execPath, args: ['bin/cli.js', ...rest] };
  }
  if (reg.command === 'node') return { cmd: process.execPath, args: reg.args };
  throw new Error(`unsupported command: ${reg.command}`);
}

function handshake(cmd: string, args: string[]): Promise<{ init: any; tools: any }> {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let stderr = '';
    let init: any;
    const finish = (err?: Error, val?: any) => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      err ? rejectP(err) : resolveP(val);
    };
    const timer = setTimeout(() => finish(new Error(`handshake timeout; stderr=${stderr}`)), 10_000);
    const send = (m: object) => child.stdin.write(JSON.stringify(m) + '\n');
    child.on('error', (e) => finish(e));
    child.on('exit', (code) => { if (!init) finish(new Error(`server exited early (${code}); stderr=${stderr}`)); });
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { return finish(new Error(`non-JSON stdout line: ${line}`)); }
        if (msg.id === 1) {
          init = msg;
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
        } else if (msg.id === 2) {
          finish(undefined, { init, tools: msg });
        }
      }
    });
    send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'host-matrix-test', version: '0.0.0' } },
    });
  });
}

describe('host MCP registrations (issue #3)', () => {
  it.each(HOSTS)('should register a working worldgraph server in $host', async ({ load }) => {
    const regs = load();
    const wg = regs.find((r) => r.name === 'worldgraph');
    expect(wg, 'worldgraph registration missing').toBeDefined();

    expect(regs.find((r) => r.name === 'code_index')).toBeUndefined();

    for (const r of regs) {
      const joined = [r.command, ...r.args].join(' ');
      expect(joined, `${r.name}: unsupported mcp subcommand`).not.toMatch(/\bmcp\s+(?!start\b)\S+/);
      expect(joined).not.toMatch(/\bmcp index\b/);
      if (r.command === 'npx') {
        const { spec, rest } = npxParts(r.args);
        expect([OWNED, `${OWNED}@latest`], `${r.name}: wrong package ${spec}`).toContain(spec);
        expect(rest).toEqual(['mcp', 'start']);
      } else {
        expect(r.command).toBe('node');
        expect(r.args).toEqual(['bin/cli.js', 'mcp', 'start']);
      }
    }

    const local = toLocal(wg!);
    const { init, tools } = await handshake(local.cmd, local.args);
    expect(init.result.serverInfo.name).toBe('worldgraph');
    expect(typeof init.result.protocolVersion).toBe('string');
    expect(Array.isArray(tools.result.tools)).toBe(true);
    expect(tools.result.tools.length).toBeGreaterThan(0);
  }, 20_000);
});

describe('trust.json', () => {
  it('should only trust the owned npm package when a source is npm:', () => {
    const sources: string[] = readJson('trust.json').trusted_extensions.map((e: { source: string }) => e.source);
    const npmSources = sources.filter((s) => s.startsWith('npm:'));
    expect(npmSources.length).toBeGreaterThan(0);
    for (const s of npmSources) expect(s).toBe(`npm:${OWNED}`);
  });
});

describe('repo-wide guard', () => {
  it('should not contain the unowned package name or mcp index anywhere in shipped files', () => {
    const git = (args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
    const files = [...new Set([...git(['ls-files']), ...git(['ls-files', '--others', '--exclude-standard'])])];
    // Patterns are assembled so this file does not match itself.
    const bare = 'worldgraph';
    const patterns = [new RegExp(`${bare}@`), new RegExp(`npm:${bare}"`), new RegExp('\\bmcp ' + 'index\\b')];
    const offenders: string[] = [];
    for (const rel of files) {
      if (/^docs\/adr\/210-npm-identity-and-mcp-registrations\.md$/.test(rel)) continue;
      if (rel === '__tests__/host-mcp-matrix.test.ts') continue;
      let st;
      try { st = statSync(join(ROOT, rel)); } catch { continue; }
      if (!st.isFile() || st.size > 1_000_000) continue;
      const buf = readFileSync(join(ROOT, rel));
      if (buf.includes(0)) continue;
      buf.toString('utf8').split('\n').forEach((line, i) => {
        if (patterns.some((p) => p.test(line))) offenders.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    expect(offenders, `offending lines:\n${offenders.join('\n')}`).toEqual([]);
  });
});

describe('CLI mcp subcommands', () => {
  it('should return nonzero when subcommand is index', async () => {
    expect(await run(['mcp', 'index'])).not.toBe(0);
  });
  it('should return nonzero when no subcommand is given', async () => {
    expect(await run(['mcp'])).not.toBe(0);
  });
});
