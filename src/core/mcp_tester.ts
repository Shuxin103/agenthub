import { spawn } from 'node:child_process';
import type { CanonicalMcpSpec, McpHealthResultDto } from '../shared/types';

/**
 * 轻量 MCP 健康探活：
 * - stdio：启动子进程，发送 JSON-RPC initialize + tools/list，校验响应后优雅终止
 * - sse / streamable_http：发送 HTTP initialize POST 或 HEAD/GET 探活
 */
export async function testMcpServerHealth(
  spec: CanonicalMcpSpec,
  resolvedEnv: Record<string, string>,
  timeoutMs = 12_000
): Promise<McpHealthResultDto> {
  const started = Date.now();
  if (spec.transport !== 'stdio') {
    return testHttpMcp(spec, started, timeoutMs);
  }
  return testStdioMcp(spec, resolvedEnv, started, timeoutMs);
}

async function testHttpMcp(
  spec: CanonicalMcpSpec,
  started: number,
  timeoutMs: number
): Promise<McpHealthResultDto> {
  if (!spec.url) {
    return { ok: false, latencyMs: 0, error: '未配置远程 URL' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(spec.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(spec.headers ?? {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'AgentHub', version: '1.0.0' },
        },
      }),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    if (res.ok) {
      let serverName: string | undefined;
      let serverVersion: string | undefined;
      try {
        const text = await res.text();
        const jsonLine = text.startsWith('data:')
          ? text.split('\n').find((l) => l.startsWith('data:'))?.slice(5).trim()
          : text;
        if (jsonLine) {
          const parsed = JSON.parse(jsonLine);
          serverName = parsed?.result?.serverInfo?.name;
          serverVersion = parsed?.result?.serverInfo?.version;
        }
      } catch {
        // non-JSON SSE stream ok
      }
      return { ok: true, latencyMs, serverName, serverVersion };
    }
    return {
      ok: false,
      latencyMs,
      error: `HTTP ${res.status} ${res.statusText}`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: (err as Error).message,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function testStdioMcp(
  spec: CanonicalMcpSpec,
  resolvedEnv: Record<string, string>,
  started: number,
  timeoutMs: number
): Promise<McpHealthResultDto> {
  if (!spec.command) {
    return { ok: false, latencyMs: 0, error: '未配置启动命令 command' };
  }

  return new Promise<McpHealthResultDto>((resolve) => {
    let settled = false;
    let buffer = '';
    let stderrBuf = '';
    let serverName: string | undefined;
    let serverVersion: string | undefined;

    const child = spawn(spec.command!, spec.args ?? [], {
      cwd: spec.cwd,
      env: { ...process.env, ...resolvedEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const finish = (result: McpHealthResultDto) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        latencyMs: Date.now() - started,
        error: `MCP 握手超时 (${timeoutMs}ms)${stderrBuf ? `: ${stderrBuf.slice(0, 200)}` : ''}`,
      });
    }, timeoutMs);

    child.on('error', (err) => {
      finish({
        ok: false,
        latencyMs: Date.now() - started,
        error: `启动失败: ${err.message}`,
      });
    });

    child.on('exit', (code) => {
      if (!settled) {
        finish({
          ok: false,
          latencyMs: Date.now() - started,
          error: `进程提前退出 (code=${code})${stderrBuf ? `: ${stderrBuf.slice(0, 200)}` : ''}`,
        });
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1 && msg.result) {
            serverName = msg.result?.serverInfo?.name;
            serverVersion = msg.result?.serverInfo?.version;
            // 发送 initialized 通知并查询 tools/list
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
            );
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`
            );
          } else if (msg.id === 2) {
            const tools = Array.isArray(msg.result?.tools) ? msg.result.tools : [];
            finish({
              ok: true,
              latencyMs: Date.now() - started,
              serverName,
              serverVersion,
              toolsCount: tools.length,
              toolNames: tools.map((t: { name?: string }) => String(t.name ?? '')).filter(Boolean),
            });
          } else if (msg.error) {
            finish({
              ok: false,
              latencyMs: Date.now() - started,
              error: msg.error.message || JSON.stringify(msg.error),
            });
          }
        } catch {
          // 忽略非 JSON 日志行
        }
      }
    });

    // 发送 initialize 请求
    const initPayload = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'AgentHub', version: '1.0.0' },
      },
    };
    child.stdin.write(`${JSON.stringify(initPayload)}\n`);
  });
}
