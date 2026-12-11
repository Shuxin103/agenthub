import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentHubService } from '../service';

let sandbox: string;
let service: AgentHubService;
let registry: http.Server | undefined;

beforeEach(async () => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mcp-source-'));
  service = await AgentHubService.create({ hubRoot: path.join(sandbox, 'store'), platformEnv: { homeDir: sandbox } });
});
afterEach(async () => {
  service.close();
  if (registry) await new Promise<void>((resolve) => registry!.close(() => resolve()));
  registry = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

it('detects npm launcher updates, preserves the original method, and only upgrades on user action', async () => {
  registry = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name: 'fixture-mcp', 'dist-tags': { latest: '2.0.0' },
      versions: { '1.0.0': { name: 'fixture-mcp', version: '1.0.0' }, '2.0.0': { name: 'fixture-mcp', version: '2.0.0' } } }));
  });
  await new Promise<void>((resolve) => registry!.listen(0, '127.0.0.1', () => resolve()));
  const addr = registry.address() as import('node:net').AddressInfo;
  vi.stubEnv('npm_config_registry', `http://127.0.0.1:${addr.port}/`);
  vi.stubEnv('npm_config_cache', path.join(sandbox, 'npm-cache'));
  const a = service.addCustomAgent({ name: 'Fixture A', mcpPath: path.join(sandbox, 'a.json') });
  const b = service.addCustomAgent({ name: 'Fixture B', mcpPath: path.join(sandbox, 'b.json') });
  const mcp = await service.installMcp({
    sourceType: 'local', slug: 'fixture', bindAgentIds: [a.id, b.id],
    mcpConfig: { slug: 'fixture', transport: 'stdio', runtime: 'system_cmd', command: 'npx',
      args: ['--yes', 'fixture-mcp@1.0.0', '--test'], cwd: sandbox, envSchema: [] },
  });
  const [check] = await service.checkUpdates([mcp.id]);
  expect(check).toMatchObject({ currentVersion: '1.0.0', latestVersion: '2.0.0', updateAvailable: true });
  expect(service.getMcp(mcp.id)?.externalUpdate?.method).toBe('npx');
  expect(fs.readFileSync(a.effectiveMcpPath!, 'utf8')).toContain('fixture-mcp@1.0.0');
  await expect(service.upgradeAsset(mcp.id)).resolves.toMatchObject({ ok: true, newVersion: '2.0.0' });
  for (const agent of [a, b]) {
    const actual = JSON.parse(fs.readFileSync(agent.effectiveMcpPath!, 'utf8')).mcpServers.fixture;
    expect(actual).toMatchObject({ command: 'npx', cwd: sandbox, args: ['--yes', 'fixture-mcp@2.0.0', '--test'] });
  }
  expect(service.getMcp(mcp.id)?.mcpConfig.runtime).toBe('system_cmd');
  expect(service.getMcp(mcp.id)?.updateAvailable).toBe(false);

  service.updateSettings({ checkMcpDaily: true });
  expect(await service.checkDailyMcps(new Date(2026, 11, 3, 9))).toBe(0);
  expect(await service.checkDailyMcps(new Date(2026, 11, 3, 21))).toBeNull();
  expect(await service.checkDailyMcps(new Date(2026, 11, 4, 9))).toBe(0);
}, 20_000);

it('updates a uvx --from pin without changing its executable name or arguments', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ info: { version: '2.2.0' } }), { status: 200 })));
  const mcp = await service.installMcp({
    sourceType: 'local', slug: 'fixture-python',
    mcpConfig: { slug: 'fixture-python', transport: 'stdio', runtime: 'system_cmd', command: 'uvx',
      args: ['--from', 'fixture-python==1.1.0', 'fixture', '--keep'], envSchema: [] },
  });
  expect((await service.checkUpdates([mcp.id]))[0].updateAvailable).toBe(true);
  await service.upgradeAsset(mcp.id);
  expect(service.getMcp(mcp.id)?.mcpConfig.args).toEqual(['--from', 'fixture-python==2.2.0', 'fixture', '--keep']);
});

it('cannot upgrade an external script with no verified installation source', async () => {
  const mcp = await service.installMcp({
    sourceType: 'local', slug: 'custom',
    mcpConfig: { slug: 'custom', transport: 'stdio', runtime: 'system_cmd',
      command: '/example/my-mcp.sh', args: [], envSchema: [] },
  });
  expect((await service.checkUpdates([mcp.id]))[0].updateAvailable).toBe(false);
  await expect(service.upgradeAsset(mcp.id)).rejects.toThrow(/重新检查/);
});

it('detects Agent-side MCP drift and supports readopt, backup-and-overwrite upgrade, and safe detach/uninstall', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ info: { version: '2026.12.5' } }), { status: 200 }))
  );
  const claude = service.updateAgentControl({
    agentId: 'claude-code',
    manageSkills: false,
    manageMcp: true,
    manageRules: false,
  });
  const configPath = claude.effectiveMcpPath!;
  const mcp = await service.installMcp({
    sourceType: 'local',
    slug: 'git',
    bindAgentIds: ['claude-code'],
    mcpConfig: {
      slug: 'git',
      transport: 'stdio',
      runtime: 'system_cmd',
      command: 'uvx',
      args: ['mcp-server-git@2026.11.27'],
      envSchema: [],
    },
  });

  expect((await service.checkUpdates([mcp.id]))[0].updateAvailable).toBe(true);

  // 模拟外部修改 ~/.claude.json：去掉版本钉死并新增 DO_NOT_TRACK=1
  const edited = {
    mcpServers: {
      git: {
        type: 'stdio',
        command: 'uvx',
        args: ['mcp-server-git'],
        env: { DO_NOT_TRACK: '1' },
      },
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(edited, null, 2));

  // 1. 列表应立即识别出 dirty 状态
  expect(service.getMcp(mcp.id)?.bindings[0]?.status).toBe('dirty');

  // 2. 默认 abort 策略返回 dirtyConflict 而不静默覆盖
  const blocked = await service.upgradeAsset(mcp.id, 'abort');
  expect(blocked.ok).toBe(false);
  expect(blocked.dirtyConflict).toBe(true);
  expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers.git.args).toEqual(['mcp-server-git']);

  // 3. backup_and_overwrite 自动备份并保留 DO_NOT_TRACK 同时升级到 2026.12.5
  const forced = await service.upgradeAsset(mcp.id, 'backup_and_overwrite');
  expect(forced.ok).toBe(true);
  expect(forced.newVersion).toBe('2026.12.5');
  expect(service.listBackups().length).toBeGreaterThan(0);
  const afterForce = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers.git;
  expect(afterForce.args).toEqual(['mcp-server-git@2026.12.5']);
  expect(afterForce.env).toEqual({ DO_NOT_TRACK: '1' });
  expect(service.getMcp(mcp.id)?.bindings[0]?.status).toBe('active');

  // 4. 再次外部修改后，通过 readoptMcpFromAgent 同步回 AgentHub
  const edited2 = {
    mcpServers: {
      git: {
        type: 'stdio',
        command: 'uvx',
        args: ['mcp-server-git@2026.11.27'],
        env: { DO_NOT_TRACK: '1', CUSTOM_FLAG: 'yes' },
      },
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(edited2, null, 2));
  expect(service.getMcp(mcp.id)?.bindings[0]?.status).toBe('dirty');

  const readopted = await service.readoptMcpFromAgent(mcp.id, 'claude-code');
  expect(readopted.bindings[0]?.status).toBe('active');
  expect(readopted.mcpConfig.plainEnv).toEqual({ DO_NOT_TRACK: '1', CUSTOM_FLAG: 'yes' });
  expect(readopted.updateAvailable).toBe(true);

  // 重新接管后直接默认升级成功
  const upgradedAfterReadopt = await service.upgradeAsset(mcp.id);
  expect(upgradedAfterReadopt.ok).toBe(true);
  expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers.git.env).toEqual({
    DO_NOT_TRACK: '1',
    CUSTOM_FLAG: 'yes',
  });

  // 5. 再次外部修改后，安全保留原配置解除绑定或卸载不报错
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { git: { command: 'uvx', args: ['mcp-server-git'], env: { KEEP: '1' } } } }));
  service.uninstallMcp(mcp.id, false);
  expect(service.getMcp(mcp.id)).toBeNull();
  expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers.git.env).toEqual({ KEEP: '1' });
});
