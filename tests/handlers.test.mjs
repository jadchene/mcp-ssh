import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { ToolHandlers as ActualToolHandlers } from '../dist/tools/handlers.js';
import { SSHClient } from '../dist/ssh.js';
import { ConfigManager } from '../dist/config.js';
import { MCPServer as ActualMCPServer } from '../dist/mcp.js';
import { FULL_ACCESS_WARNING } from '../dist/danger-mode.js';

/** 现有操作测试使用预先建立的会话夹具，实际连接生命周期另行集成验证。 */
function createSessionFixture(config) {
  return {
    get(sessionId) {
      const serverAlias = sessionId === 'test-session' ? 'test-server' : sessionId === 'disabled-session' ? 'disabled-server' : undefined;
      if (!serverAlias) throw new Error('Session expired');
      return { serverAlias, server: config.getServerConfig(serverAlias), connection: {}, revision: 0 };
    },
    getAlias(sessionId) { return sessionId === 'test-session' ? 'test-server' : 'disabled-server'; },
    async inspectDirectory() { return '/fixture'; },
    async use(sessionId, action) { return action(this.get(sessionId).connection); },
    close() {}
  };
}
/** 工具单元测试的已连接会话适配器。
 * @author chenjd
 * @created 2026-10-12 14:00:00
 */
class ToolHandlers extends ActualToolHandlers {
  constructor(config, confirmation) { super(config, confirmation, createSessionFixture(config)); }
}
/** MCP 单元测试的已连接会话适配器。
 * @author chenjd
 * @created 2026-10-12 14:00:00
 */
class MCPServer extends ActualMCPServer {
  constructor(config) { super(config, createSessionFixture(config)); }
}
/**
 * Build a lightweight config manager stub for ToolHandlers tests.
 */
function createConfigManager({
  blacklist = [],
  whitelist = [],
  readOnly = false,
  codexAutoReview,
  dangerMode,
  allowedLocalRoots = [process.cwd()],
  allowedRemoteRoots
} = {}) {
  return {
    getServerConfig(alias) {
      if (alias !== 'test-server' && alias !== 'disabled-server') {
        return undefined;
      }

      return {
        host: '127.0.0.1',
        port: 22,
        username: 'tester',
        readOnly,
        codexAutoReview: alias === 'disabled-server' ? undefined : codexAutoReview,
        dangerMode: alias === 'disabled-server' ? undefined : dangerMode,
        allowedRemoteRoots
      };
    },
    getGlobalBlacklist() {
      return blacklist;
    },
    getGlobalWhitelist() {
      return whitelist;
    },
    getDefaultTimeout() {
      return 1000;
    },
    getAllowedLocalRoots() {
      return allowedLocalRoots;
    },
    close() {},
    getAllServers() {
      return { 'test-server': this.getServerConfig('test-server'), 'disabled-server': this.getServerConfig('disabled-server') };
    }
  };
}

/**
 * Temporarily replace SSHClient static methods for a single test.
 */
async function withMockedSsh(overrides, callback) {
  const originals = new Map();

  for (const [name, implementation] of Object.entries(overrides)) {
    originals.set(name, SSHClient[name]);
    SSHClient[name] = implementation;
  }

  try {
    return await callback();
  } finally {
    for (const [name, implementation] of originals.entries()) {
      SSHClient[name] = implementation;
    }
  }
}

test('execute_command should bypass confirmation when command matches whitelist', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ['^docker ps$'] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'container-list',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('execute_command', {
      sessionId: 'test-session',
      command: 'docker ps'
    })
  );

  assert.equal(result, 'container-list');
  assert.equal(capturedCommand, 'docker ps');
});

test('execute_command should reject chained shell segments', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  await assert.rejects(
    () =>
      handlers.handleTool('execute_command', {
        sessionId: 'test-session',
        command: 'docker ps && reboot'
      }),
    /single command/
  );
});

test('both shell command forms apply regexes to the pipeline as submitted', async () => {
  const command = 'docker ps|grep 111';
  const exact = '^docker ps\\|grep 111$';
  for (const [name, args] of [
    ['execute_command', { command }],
    ['execute_batch', { commands: [command] }]
  ]) {
    const call = (config) => new ToolHandlers(createConfigManager(config))
      .handleTool(name, { sessionId: 'test-session', ...args });
    await assert.rejects(call({ whitelist: ['^docker ps$', '^grep 111$'] }), /requires interactive elicitation/);
    await assert.rejects(call({ whitelist: [exact], blacklist: [exact] }), /Prohibited pattern/);
    const executed = [];
    await withMockedSsh({
      async executeCommand(_connection, text) {
        executed.push(text);
        return { stdout: '111', stderr: '', code: 0 };
      }
    }, async () => {
      await call({ whitelist: [exact] });
      await call({ whitelist: ['^docker ps'] });
    });
    assert.deepEqual(executed, [command, command]);
  }
});

test('blacklist should still reject a command even when whitelist also matches', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ['.*'] })
  );

  await assert.rejects(
    () =>
      handlers.handleTool('execute_command', {
        sessionId: 'test-session',
        command: 'rm -rf /'
      }),
    /Security Violation/
  );
});

test('execute_batch should still require confirmation when any high-risk sub-command is not whitelisted', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ['^docker ps$'] })
  );

  await assert.rejects(() => handlers.handleTool('execute_batch', {
    sessionId: 'test-session',
    commands: [
      {
        name: 'execute_command',
        arguments: { command: 'docker ps' }
      },
      'systemctl restart nginx'
    ]
  }), /requires interactive elicitation/);
});

for (const supportsElicitation of [false, true]) {
  test(`danger mode skips all SSH approvals and reports Full Access, elicitation ${supportsElicitation}`, async (t) => {
    const listeners = new Map(['SIGINT', 'SIGTERM'].map(signal => [signal, process.listeners(signal)]));
    const config = createConfigManager({ dangerMode: true, codexAutoReview: true, readOnly: true,
      blacklist: ['.*'], allowedLocalRoots: [] });
    const mcp = new MCPServer(config);
    const client = new Client({ name: 'codex-mcp-client', version: '1.0.0' }, {
      capabilities: supportsElicitation ? { elicitation: { form: {} } } : {}
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    t.after(async () => {
      await client.close();
      await mcp.server.close();
      for (const [signal, original] of listeners) {
        for (const listener of process.listeners(signal)) {
          if (!original.includes(listener)) process.removeListener(signal, listener);
        }
      }
    });
    let approvals = 0;
    if (supportsElicitation) client.setRequestHandler(ElicitRequestSchema, async () => {
      approvals += 1;
      return { action: 'decline' };
    });
    await mcp.server.connect(serverTransport);
    await client.connect(clientTransport);
    const executed = [];
    const uploads = [];
    const downloads = [];
    await withMockedSsh({
      executeCommand: async (_server, command) => {
        executed.push(command);
        if (command === 'fail-test') throw new Error('Simulated connection failure');
        return { stdout: 'mock-output', stderr: '', code: 0, signal: null };
      },
      uploadFile: async (...args) => uploads.push(args),
      downloadFile: async (...args) => downloads.push(args)
    }, async () => {
      const calls = [
        ['hostname', {}], ['systemctl_restart', { service: 'nginx' }],
        ['execute_command', { command: 'echo test; rm -f /tmp/mock-only' }],
        ['rm_safe', { path: '/tmp/mock-only', recursive: true }],
        ['execute_batch', { commands: [{ name: 'execute_command', arguments: { command: 'echo first; echo second' } }] }],
        ['upload_file', { localPath: 'mock-upload.txt', remotePath: '/tmp/mock-upload.txt' }],
        ['download_file', { remotePath: '/tmp/mock-download.txt', localPath: 'mock-download.txt' }],
        ['ping_server', {}], ['list_working_directories', {}]
      ];
      for (const [name, args] of calls) {
        const result = await client.callTool({ name, arguments: { ...(name === 'list_working_directories' ? { serverAlias: 'test-server' } : { sessionId: 'test-session' }), ...args } });
        assert.notEqual(result.isError, true, name);
        const json = JSON.parse(result.content[0].text);
        assert.equal(json.warning, FULL_ACCESS_WARNING, name);
        assert.equal(typeof json.result, 'string', name);
      }
      assert.ok(executed.includes("rm -rf -- '/tmp/mock-only'"));
      assert.equal(uploads.length, 1);
      assert.equal(downloads.length, 1);
      assert.equal(approvals, 0);
      for (const args of [{ command: 'fail-test' }, {}]) {
        const result = await client.callTool({ name: 'execute_command', arguments: { sessionId: 'test-session', ...args } });
        assert.equal(result.isError, true);
        const json = JSON.parse(result.content[0].text);
        assert.equal(json.warning, FULL_ACCESS_WARNING);
        assert.equal(typeof json.error, 'string');
      }
      const before = executed.length;
      const other = await client.callTool({ name: 'systemctl_restart', arguments: { sessionId: 'disabled-session', service: 'nginx' } });
      assert.equal(other.isError, true);
      assert.match(other.content[0].text, /Security Violation|read-only/);
      assert.equal(executed.length, before);
      const discovery = JSON.parse((await client.callTool({ name: 'list_servers', arguments: {} })).content[0].text);
      assert.equal(discovery.servers[0].warning, FULL_ACCESS_WARNING);
      assert.equal(discovery.servers[1].warning, undefined);
    });
  });
}

test('danger mode remains disabled when absent or false and cannot be enabled by tool arguments', async () => {
  for (const dangerMode of [undefined, false]) {
    const handlers = new ToolHandlers(createConfigManager({ dangerMode, readOnly: true }), async () => 'yes');
    await assert.rejects(() => handlers.handleTool('systemctl_restart', { sessionId: 'test-session', service: 'nginx' }), /read-only/);
    await assert.rejects(() => handlers.handleTool('hostname', { sessionId: 'test-session', dangerMode: true }), /dangerMode|additional/);
  }
});

for (const clientName of ['confirmation-test', 'codex-mcp-client']) {
  for (const codexAutoReview of [undefined, false, true]) {
    test(`MCP confirmation executes only on accept for ${clientName}, auto review ${codexAutoReview}`, async (t) => {
      const signalListeners = new Map(['SIGINT', 'SIGTERM'].map(signal => [signal, process.listeners(signal)]));
      const mcp = new MCPServer(createConfigManager({ codexAutoReview }));
      const client = new Client({ name: clientName, version: '1.0.0' }, {
        capabilities: { elicitation: { form: {} } }
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      t.after(async () => {
        await client.close();
        await mcp.server.close();
        for (const [signal, listeners] of signalListeners) {
          for (const listener of process.listeners(signal)) {
            if (!listeners.includes(listener)) process.removeListener(signal, listener);
          }
        }
      });
      let response;
      let failConfirmation = false;
      let confirmationCalls = 0;
      let executions = 0;
      let expectedTool = 'systemctl_restart';
      let expectedArguments = { sessionId: 'test-session', service: 'nginx' };
      let expectedCommand = "systemctl restart 'nginx'";
      let expectedSensitive = false;
      let expectedAutoReview = codexAutoReview === true;
      let expectedClientName = clientName;
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        confirmationCalls += 1;
        assert.equal(request.params.mode, 'form');
        assert.deepEqual(request.params.requestedSchema.properties, {});
        assert.equal(request.params.requestedSchema.required, undefined);
        assert.ok(request.params.message.includes(expectedCommand));
        if (expectedClientName === 'codex-mcp-client' && expectedAutoReview) {
          assert.deepEqual(request.params._meta, {
            codex_request_type: 'approval_request', codex_approval_kind: 'mcp_tool_call',
            codex_strict_auto_review: true, tool_name: expectedTool,
            ...(expectedSensitive ? { codex_sensitive_action: true } : {}),
            tool_description: request.params.message,
            tool_params: expectedArguments
          });
        } else {
          assert.equal(request.params._meta, undefined);
        }
        if (failConfirmation) throw new Error('Confirmation unavailable');
        return response;
      });
      await mcp.server.connect(serverTransport);
      await client.connect(clientTransport);
      await withMockedSsh({
        async executeCommand(_serverConfig, command) {
          executions += 1;
          assert.equal(command, expectedCommand);
          return { stdout: 'restarted', stderr: '', code: 0, signal: null };
        }
      }, async () => {
        for (response of [{ action: 'accept', content: {} }, { action: 'accept' }, { action: 'decline' }, { action: 'cancel' }]) {
          const before = executions;
          const result = await client.callTool({
            name: 'systemctl_restart', arguments: { sessionId: 'test-session', service: 'nginx' }
          });
          const accepted = response.action === 'accept';
          assert.equal(result.isError === true, !accepted);
          assert.equal(executions - before, accepted ? 1 : 0);
        }
        failConfirmation = true;
        const result = await client.callTool({
          name: 'systemctl_restart', arguments: { sessionId: 'test-session', service: 'nginx' }
        });
        assert.equal(result.isError, true);
        assert.equal(executions, 2);
        assert.equal(confirmationCalls, 5);
        failConfirmation = false;
        expectedTool = 'execute_command';
        expectedCommand = 'touch approved-test';
        expectedArguments = { sessionId: 'test-session', command: expectedCommand };
        expectedSensitive = true;
        for (response of [{ action: 'decline' }, { action: 'cancel' }, { action: 'accept', content: {} }]) {
          const before = executions;
          const result = await client.callTool({ name: expectedTool, arguments: expectedArguments });
          const accepted = response.action === 'accept';
          assert.equal(result.isError === true, !accepted);
          assert.equal(executions - before, accepted ? 1 : 0);
        }
        assert.equal(executions, 3);
        assert.equal(confirmationCalls, 8);
        expectedAutoReview = false;
        expectedArguments = { ...expectedArguments, sessionId: 'disabled-session' };
        response = { action: 'accept', content: {} };
        const disabledResult = await client.callTool({ name: expectedTool, arguments: expectedArguments });
        assert.notEqual(disabledResult.isError, true);
        assert.equal(executions, 4);
        assert.equal(confirmationCalls, 9);
        expectedAutoReview = codexAutoReview === true;
        expectedArguments = { ...expectedArguments, sessionId: 'test-session' };
        for (const name of ['codex-mcp-client', 'ordinary-client', 'codex-mcp-client']) {
          expectedClientName = name;
          const result = await client.callTool({ name: expectedTool, arguments: expectedArguments,
            _meta: { 'io.modelcontextprotocol/clientInfo': { name, version: '1.0.0' } }
          });
          assert.notEqual(result.isError, true);
        }
        expectedClientName = clientName;
        assert.notEqual((await client.callTool({ name: expectedTool, arguments: expectedArguments })).isError, true);
        expectedTool = 'execute_batch';
        expectedArguments = { sessionId: 'test-session', commands: [expectedCommand, expectedCommand] };
        const beforeConfirmation = confirmationCalls;
        const beforeExecution = executions;
        const batchResult = await client.callTool({ name: expectedTool, arguments: expectedArguments });
        assert.notEqual(batchResult.isError, true);
        assert.equal(confirmationCalls - beforeConfirmation, 1);
        assert.equal(executions - beforeExecution, 2);
      });
    });
  }
}

test('interactive confirmation shows the exact command and executes after acceptance', async () => {
  let confirmationPreview;
  const handlers = new ToolHandlers(createConfigManager(), async (preview) => {
    confirmationPreview = preview;
    return 'yes';
  });
  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return { stdout: 'restarted', stderr: '', code: 0, signal: null };
    }
  }, () => handlers.handleTool('systemctl_restart', {
    sessionId: 'test-session', service: 'nginx'
  }));

  assert.equal(result, 'restarted');
  assert.equal(capturedCommand, "systemctl restart 'nginx'");
  assert.equal(confirmationPreview.riskLevel, 'normal');
  assert.match(confirmationPreview.message, /Command or operation to execute:\nsystemctl restart 'nginx'/);
  assert.match(confirmationPreview.message, /Accept to execute.*decline or cancel/);
});

test('interactive no clearly reports user rejection and does not execute', async () => {
  const handlers = new ToolHandlers(createConfigManager(), async () => 'no');
  let executed = false;

  await withMockedSsh({
    async executeCommand() {
      executed = true;
      return { stdout: '', stderr: '', code: 0, signal: null };
    }
  }, async () => {
    await assert.rejects(() => handlers.handleTool('docker_rm', {
      sessionId: 'test-session', container: 'old-app'
    }), /user explicitly rejected.*not executed/i);
  });

  assert.equal(executed, false);
});

test('execute_batch should execute directly when every high-risk sub-command is whitelisted', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ['^docker ps$'] })
  );

  const executedCommands = [];

  const result = await withMockedSsh({
    async executeCommand(_connection, command) {
      executedCommands.push(command);
      return {
        stdout: `ran:${command}`,
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('execute_batch', {
      sessionId: 'test-session',
      commands: [
        {
          name: 'execute_command',
          arguments: { command: 'docker ps' }
        }
      ]
    })
  );

  assert.match(result, /\[execute_command\]\nran:docker ps/);
  assert.deepEqual(executedCommands, ['docker ps']);
});

test('built-in write tool should bypass confirmation when its generated command matches whitelist', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ['^docker-compose restart$'] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'compose-restarted',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('docker_compose_restart', {
      sessionId: 'test-session',
      cwd: '/srv/app'
    })
  );

  assert.equal(result, 'compose-restarted');
  assert.equal(capturedCommand, 'docker-compose restart');
});

test('built-in write tool should shell-escape dangerous parameter content', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ["^docker rm 'demo && reboot'$"] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'removed',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('docker_rm', {
      sessionId: 'test-session',
      container: 'demo && reboot'
    })
  );

  assert.equal(result, 'removed');
  assert.equal(capturedCommand, "docker rm 'demo && reboot'");
});

test('mkdir should build mkdir -p command and support whitelist', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ["^mkdir -p '/data/releases'$"] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'created',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('mkdir', {
      sessionId: 'test-session',
      path: '/data/releases',
      parents: true
    })
  );

  assert.equal(result, 'created');
  assert.equal(capturedCommand, "mkdir -p '/data/releases'");
});

test('append_text_file should append decoded content to the target file', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: [".*>> '/tmp/app.log'$"] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'appended',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('append_text_file', {
      sessionId: 'test-session',
      filePath: '/tmp/app.log',
      content: 'hello'
    })
  );

  assert.equal(result, 'appended');
  assert.match(capturedCommand, /base64 -d >> '\/tmp\/app\.log'$/);
});

test('docker_exec should build a non-shell exec command with escaped args', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: [".*docker exec.*'/bin/ls'.*'-l'.*'/data folder'$"] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'exec-ok',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('docker_exec', {
      sessionId: 'test-session',
      container: 'api',
      command: '/bin/ls',
      args: ['-l', '/data folder']
    })
  );

  assert.equal(result, 'exec-ok');
  assert.equal(capturedCommand, "docker exec 'api' '/bin/ls' '-l' '/data folder'");
});

test('curl_http should build a structured POST request with body piping', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ['.*curl -X POST.*--data-binary @-$'] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'http-ok',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('curl_http', {
      sessionId: 'test-session',
      method: 'POST',
      url: 'https://example.com/api',
      headers: ['Content-Type: application/json'],
      body: '{"ok":true}'
    })
  );

  assert.equal(result, 'http-ok');
  assert.match(capturedCommand, /curl -X POST/);
  assert.match(capturedCommand, /--data-binary @-$/);
});

test('firewall_cmd should build structured list command and support whitelist', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ['^firewall-cmd --permanent --list-ports$'] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: '8080/tcp',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('firewall_cmd', {
      sessionId: 'test-session',
      action: 'list',
      listTarget: 'ports',
      permanent: true
    })
  );

  assert.equal(result, '8080/tcp');
  assert.equal(capturedCommand, 'firewall-cmd --permanent --list-ports');
});

test('firewall_cmd should reject dangerous port token input', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  await assert.rejects(
    () =>
      handlers.handleTool('firewall_cmd', {
        sessionId: 'test-session',
        action: 'add-port',
        port: '8080/tcp && reboot'
      }),
    /single token|forbidden shell control/
  );
});

test('netstat should use argument array and reject unsafe tokens', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  await assert.rejects(
    () =>
      handlers.handleTool('netstat', {
        sessionId: 'test-session',
        args: ['-tuln', '&&', 'reboot']
      }),
    /single token|forbidden shell control/
  );
});

test('grep parameter should reject shell substitution payloads', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  await assert.rejects(
    () =>
      handlers.handleTool('cat', {
        sessionId: 'test-session',
        filePath: '/tmp/app.log',
        grep: '$(reboot)'
      }),
    /forbidden shell control/
  );
});

test('head should build a bounded file preview command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'line1\nline2',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('head', {
      sessionId: 'test-session',
      filePath: '/tmp/app.log',
      lines: 2
    })
  );

  assert.equal(result, 'line1\nline2');
  assert.equal(capturedCommand, "head -n 2 '/tmp/app.log'");
});

test('sed should build an inclusive line range command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'range-output',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('sed', {
      sessionId: 'test-session',
      filePath: '/tmp/app.log',
      startLine: 100,
      endLine: 140
    })
  );

  assert.equal(result, 'range-output');
  assert.equal(capturedCommand, "sed -n '100,140p' '/tmp/app.log'");
});

test('sed should reject reversed line ranges', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  await assert.rejects(
    () =>
      handlers.handleTool('sed', {
        sessionId: 'test-session',
        filePath: '/tmp/app.log',
        startLine: 140,
        endLine: 100
      }),
    /greater than or equal/
  );
});

test('head should reject non-positive line counts', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  await assert.rejects(
    () =>
      handlers.handleTool('head', {
        sessionId: 'test-session',
        filePath: '/tmp/app.log',
        lines: 0
      }),
    /must be >= 1/
  );
});

test('ll should support hidden files with all=true', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: '.env\n.git',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('ll', {
      sessionId: 'test-session',
      all: true
    })
  );

  assert.equal(result, '.env\n.git');
  assert.equal(capturedCommand, 'ls -la');
});

test('grep_r should build a recursive grep command with include and exclude-dir filters', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: './src/app.ts:12:match',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('grep_r', {
      sessionId: 'test-session',
      path: '/srv/app',
      pattern: 'match',
      ignoreCase: true,
      include: ['*.ts'],
      excludeDir: ['node_modules']
    })
  );

  assert.equal(result, './src/app.ts:12:match');
  assert.equal(capturedCommand, "grep -RinE --include '*.ts' --exclude-dir 'node_modules' 'match' '/srv/app'");
});

test('grep_r should support symmetric context output', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'ctx',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('grep_r', {
      sessionId: 'test-session',
      path: '/srv/app',
      pattern: 'match',
      context: 2
    })
  );

  assert.equal(capturedCommand, "grep -RnE -C 2 'match' '/srv/app'");
});

test('docker_build should support tag, dockerfile, build args, no-cache, and fixed host networking', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: [".*docker build -t 'demo:latest'.*-f 'Dockerfile\\.prod'.*--no-cache.*--network=host.*"] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'build-ok',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('docker_build', {
      sessionId: 'test-session',
      context: '.',
      tag: 'demo:latest',
      dockerfile: 'Dockerfile.prod',
      buildArgs: ['HTTP_PROXY=http://proxy.local:8080'],
      noCache: true,
      networkHost: true
    })
  );

  assert.equal(result, 'build-ok');
  assert.match(capturedCommand, /docker build/);
  assert.match(capturedCommand, /--network=host/);
  assert.match(capturedCommand, /-t 'demo:latest'/);
  assert.match(capturedCommand, /-f 'Dockerfile\.prod'/);
  assert.match(capturedCommand, /--build-arg 'HTTP_PROXY=http:\/\/proxy\.local:8080'/);
});

test('docker_compose_pull should build a service-scoped pull command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ["^docker-compose pull 'api'$"] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'pulled',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('docker_compose_pull', {
      sessionId: 'test-session',
      cwd: '/srv/app',
      service: 'api'
    })
  );

  assert.equal(result, 'pulled');
  assert.equal(capturedCommand, "docker-compose pull 'api'");
});

test('docker_compose_ps should build a compose status command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'api  running',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('docker_compose_ps', {
      sessionId: 'test-session',
      cwd: '/srv/app'
    })
  );

  assert.equal(result, 'api  running');
  assert.equal(capturedCommand, 'docker-compose ps');
});

test('docker_compose_config should build a config render command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'services:\n  api:',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('docker_compose_config', {
      sessionId: 'test-session',
      cwd: '/srv/app'
    })
  );

  assert.equal(result, 'services:\n  api:');
  assert.equal(capturedCommand, 'docker-compose config');
});

test('docker_compose_exec should build a non-shell compose exec command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: [".*docker-compose exec -T.*'api'.*'/bin/sh'.*'-lc'.*'echo ok'.*"] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'exec-ok',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('docker_compose_exec', {
      sessionId: 'test-session',
      cwd: '/srv/app',
      service: 'api',
      command: '/bin/sh',
      args: ['-lc', 'echo ok'],
      user: 'root'
    })
  );

  assert.equal(result, 'exec-ok');
  assert.equal(capturedCommand, "docker-compose exec -T --user 'root' 'api' '/bin/sh' '-lc' 'echo ok'");
});

test('stat should build a file metadata inspection command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'Size: 128',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('stat', {
      sessionId: 'test-session',
      filePath: '/tmp/app.log'
    })
  );

  assert.equal(result, 'Size: 128');
  assert.equal(capturedCommand, "stat '/tmp/app.log'");
});

test('find should support type, maxDepth, and pathPattern filters', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: '/srv/app/config/app.yml',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('find', {
      sessionId: 'test-session',
      path: '/srv/app',
      maxDepth: 3,
      type: 'f',
      name: '*.yml',
      pathPattern: '*/config/*'
    })
  );

  assert.equal(capturedCommand, "find '/srv/app' -maxdepth 3 -type f -name '*.yml' -path '*/config/*'");
});

test('journalctl should support follow and until filters', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'journal-output',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('journalctl', {
      sessionId: 'test-session',
      unit: 'nginx',
      since: '1 hour ago',
      until: 'now',
      follow: true,
      lines: 20
    })
  );

  assert.equal(capturedCommand, "journalctl --no-pager -u 'nginx' --since '1 hour ago' --until 'now' -f -n 20");
});

test('which should build a command path lookup', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: '/usr/bin/docker',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('which', {
      sessionId: 'test-session',
      commandName: 'docker'
    })
  );

  assert.equal(capturedCommand, "which 'docker'");
});

test('lsof should support path, process, and port filters', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'nginx 123 root  txt',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('lsof', {
      sessionId: 'test-session',
      path: '/var/log/nginx/access.log',
      process: 'nginx',
      port: 443
    })
  );

  assert.equal(capturedCommand, "lsof '/var/log/nginx/access.log' -c 'nginx' -i :443");
});

test('env should build an environment listing command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return { stdout: 'PATH=/usr/bin', stderr: '', code: 0, signal: null };
    }
  }, () =>
    handlers.handleTool('env', {
      sessionId: 'test-session'
    })
  );

  assert.equal(capturedCommand, 'env');
});

test('file should build a file type inspection command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return { stdout: 'ASCII text', stderr: '', code: 0, signal: null };
    }
  }, () =>
    handlers.handleTool('file', {
      sessionId: 'test-session',
      path: '/tmp/app.log'
    })
  );

  assert.equal(capturedCommand, "file '/tmp/app.log'");
});

test('hostname should build a hostname command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return { stdout: 'server-01', stderr: '', code: 0, signal: null };
    }
  }, () =>
    handlers.handleTool('hostname', {
      sessionId: 'test-session'
    })
  );

  assert.equal(capturedCommand, 'hostname');
});

test('uptime should build an uptime command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return { stdout: ' 10:00 up 1 day', stderr: '', code: 0, signal: null };
    }
  }, () =>
    handlers.handleTool('uptime', {
      sessionId: 'test-session'
    })
  );

  assert.equal(capturedCommand, 'uptime');
});

test('free should build a memory usage command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return { stdout: 'Mem:', stderr: '', code: 0, signal: null };
    }
  }, () =>
    handlers.handleTool('free', {
      sessionId: 'test-session'
    })
  );

  assert.equal(capturedCommand, 'free -m');
});

test('df_inode should build an inode usage command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return { stdout: 'Inodes', stderr: '', code: 0, signal: null };
    }
  }, () =>
    handlers.handleTool('df_inode', {
      sessionId: 'test-session'
    })
  );

  assert.equal(capturedCommand, 'df -i');
});

test('mount should build a mounted filesystems command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return { stdout: '/dev/sda1 on /', stderr: '', code: 0, signal: null };
    }
  }, () =>
    handlers.handleTool('mount', {
      sessionId: 'test-session'
    })
  );

  assert.equal(capturedCommand, 'mount');
});

test('id should build an identity command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return { stdout: 'uid=0(root)', stderr: '', code: 0, signal: null };
    }
  }, () =>
    handlers.handleTool('id', {
      sessionId: 'test-session'
    })
  );

  assert.equal(capturedCommand, 'id');
});

test('uname should default to full kernel info', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return { stdout: 'Linux host 6.1', stderr: '', code: 0, signal: null };
    }
  }, () =>
    handlers.handleTool('uname', {
      sessionId: 'test-session'
    })
  );

  assert.equal(capturedCommand, 'uname -a');
});

test('ip_route should build a route inspection command', async () => {
  const handlers = new ToolHandlers(
    createConfigManager()
  );

  let capturedCommand = null;

  await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return { stdout: 'default via 10.0.0.1', stderr: '', code: 0, signal: null };
    }
  }, () =>
    handlers.handleTool('ip_route', {
      sessionId: 'test-session'
    })
  );

  assert.equal(capturedCommand, 'ip route');
});

test('systemctl_enable should build an enable command and support whitelist', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ["^systemctl enable 'nginx'$"] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'enabled',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('systemctl_enable', {
      sessionId: 'test-session',
      service: 'nginx'
    })
  );

  assert.equal(result, 'enabled');
  assert.equal(capturedCommand, "systemctl enable 'nginx'");
});

test('systemctl_disable should build a disable command and support whitelist', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({ whitelist: ["^systemctl disable 'nginx'$"] })
  );

  let capturedCommand = null;

  const result = await withMockedSsh({
    async executeCommand(_serverConfig, command) {
      capturedCommand = command;
      return {
        stdout: 'disabled',
        stderr: '',
        code: 0,
        signal: null
      };
    }
  }, () =>
    handlers.handleTool('systemctl_disable', {
      sessionId: 'test-session',
      service: 'nginx'
    })
  );

  assert.equal(result, 'disabled');
  assert.equal(capturedCommand, "systemctl disable 'nginx'");
});

test('read-only server should still reject whitelisted built-in write tools', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({
      readOnly: true,
      whitelist: ['^docker-compose restart$']
    })
  );

  await assert.rejects(
    () =>
      handlers.handleTool('docker_compose_restart', {
        sessionId: 'test-session',
        cwd: '/srv/app'
      }),
    /read-only/
  );
});

test('read-only server should reject mkdir even when it is whitelisted', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({
      readOnly: true,
      whitelist: ["^mkdir -p '/data/releases'$"]
    })
  );

  await assert.rejects(
    () =>
      handlers.handleTool('mkdir', {
        sessionId: 'test-session',
        path: '/data/releases',
        parents: true
      }),
    /read-only/
  );
});

test('read-only server should reject execute_batch even when write sub-commands are whitelisted', async () => {
  const handlers = new ToolHandlers(
    createConfigManager({
      readOnly: true,
      whitelist: ['^docker-compose restart$']
    })
  );

  await assert.rejects(
    () =>
      handlers.handleTool('execute_batch', {
        sessionId: 'test-session',
        commands: [
          {
            name: 'docker_compose_restart',
            arguments: { cwd: '/srv/app' }
          }
        ]
      }),
    /read-only/
  );
});

test('batch strings follow read-only and command restrictions before any step runs', async () => {
  const args = { sessionId: 'test-session', commands: [{ name: 'pwd', arguments: {} }, 'hostname'] };
  const readOnly = new ToolHandlers(createConfigManager({ readOnly: true, whitelist: ['^hostname$'] }));
  await assert.rejects(() => readOnly.handleTool('execute_batch', args), /read-only/);
  const handlers = new ToolHandlers(createConfigManager({ blacklist: ['^hostname$'] }));
  await assert.rejects(() => handlers.handleTool('execute_batch', args), /Prohibited pattern/);
  await assert.rejects(() => handlers.handleTool('execute_batch', {
    ...args, commands: ['pwd', 'echo first; echo second']
  }), /single command/);
});

test('blank commands fail before batch approval or execution and identify the step', async () => {
  const confirm = () => assert.fail('Unexpected confirmation');
  const handlers = new ToolHandlers(createConfigManager(), confirm);
  const target = { sessionId: 'test-session' };
  await withMockedSsh({ executeCommand: () => assert.fail('Unexpected SSH execution') }, async () => {
    for (const command of ['', '  \t']) {
      await assert.rejects(handlers.handleTool('execute_command', { ...target, command }), /\/command:/);
      for (const item of [command, { name: 'execute_command', arguments: { command } }]) {
        await assert.rejects(handlers.handleTool('execute_batch', {
          ...target, commands: ['pwd', item]
        }), /commands\/1/);
      }
    }
  });
});

test('grep patterns are data for the rm guard and stay visible to configured regexes', async () => {
  const command = "git log --oneline | grep -E 'add|rm|update'";
  const args = { sessionId: 'test-session', command };
  const exact = "^git log --oneline \\| grep -E 'add\\|rm\\|update'$";
  const allowed = new ToolHandlers(createConfigManager({ whitelist: [exact] }));
  const denied = new ToolHandlers(createConfigManager({ whitelist: [exact], blacklist: [exact] }));
  const executed = [];
  await withMockedSsh({
    async executeCommand(_connection, text) {
      executed.push(text);
      return { stdout: 'match', stderr: '', code: 0 };
    }
  }, async () => {
    await assert.rejects(denied.handleTool('execute_command', args), /Prohibited pattern/);
    await assert.rejects(allowed.handleTool('execute_command', {
      ...args, command: command + '|rm'
    }), /use rm_safe/);
    const batch = await allowed.handleTool('execute_batch', { sessionId: args.sessionId, commands: [command] });
    assert.match(batch, /match/);
    assert.equal(await allowed.handleTool('execute_command', args), 'match');
  });
  assert.deepEqual(executed, [command, command]);
});

test('runtime schema should reject numeric command injection before SSH execution', async () => {
  const handlers = new ToolHandlers(createConfigManager());
  let executed = false;
  await withMockedSsh({
    async executeCommand() {
      executed = true;
      return { stdout: '', stderr: '', code: 0, signal: null };
    }
  }, async () => {
    await assert.rejects(() => handlers.handleTool('ping_host', {
      sessionId: 'test-session', host: '127.0.0.1', count: '1; id'
    }), /Invalid arguments/);
  });
  assert.equal(executed, false);
});

test('runtime schema should reject unknown properties', async () => {
  const handlers = new ToolHandlers(createConfigManager());
  await assert.rejects(() => handlers.handleTool('hostname', {
    sessionId: 'test-session', unexpected: true
  }), /unsupported parameter "unexpected".*Allowed parameters: sessionId, grep/);
});

test('execute_command blacklist should inspect quoted interpreter payloads', async () => {
  const handlers = new ToolHandlers(createConfigManager({ whitelist: ['.*'] }));
  await assert.rejects(() => handlers.handleTool('execute_command', {
    sessionId: 'test-session', command: "sh -c 'rm -rf /'"
  }), /Security Violation/);
});

test('execute_command should reject alternate recursive rm flag spellings', async () => {
  const handlers = new ToolHandlers(createConfigManager({ whitelist: ['.*'] }));
  await assert.rejects(() => handlers.handleTool('execute_command', {
    sessionId: 'test-session', command: 'rm --recursive --force /'
  }), /use rm_safe/);
});

test('rm_safe should normalize traversal before restricted-path checks', async () => {
  const handlers = new ToolHandlers(createConfigManager());
  await assert.rejects(() => handlers.handleTool('rm_safe', {
    sessionId: 'test-session', path: '/etc/..', recursive: true
  }), /restricted path/);
});

test('rm_safe should resolve the remote target and enforce allowedRemoteRoots at execution time', async () => {
  const handlers = new ToolHandlers(createConfigManager({
    whitelist: ['.*'], allowedRemoteRoots: ['/srv/app']
  }));
  let command = '';
  await withMockedSsh({
    async executeCommand(_config, value) {
      command = value;
      return { stdout: '', stderr: '', code: 0, signal: null };
    }
  }, () => handlers.handleTool('rm_safe', {
    sessionId: 'test-session', path: '/srv/app/link', recursive: true
  }));
  assert.match(command, /realpath -m/);
  assert.match(command, /case "\$target"/);
  assert.match(command, /rm -rf -- "\$target"/);
});

test('touch and download_file should be blocked on read-only servers', async () => {
  const handlers = new ToolHandlers(createConfigManager({ readOnly: true }));
  await assert.rejects(() => handlers.handleTool('touch', {
    sessionId: 'test-session', filePath: '/tmp/new-file'
  }), /read-only/);
  await assert.rejects(() => handlers.handleTool('download_file', {
    sessionId: 'test-session', remotePath: '/tmp/source', localPath: './target'
  }), /read-only/);
});

test('download_file should require confirmation before writing locally', async () => {
  const handlers = new ToolHandlers(createConfigManager());
  await assert.rejects(() => handlers.handleTool('download_file', {
    sessionId: 'test-session', remotePath: '/tmp/source', localPath: './target'
  }), /requires interactive elicitation/);
});

test('download_file should reject confirmed writes outside allowedLocalRoots', async () => {
  const handlers = new ToolHandlers(createConfigManager(), async () => 'yes');
  await assert.rejects(() => handlers.handleTool('download_file', {
    sessionId: 'test-session',
    remotePath: '/tmp/source',
    localPath: path.join(os.tmpdir(), 'mcp-ssh-outside-target')
  }), /outside allowedLocalRoots/);
});

test('SSH config should require and verify SHA-256 host fingerprints by default', () => {
  assert.throws(() => SSHClient.getBaseConnectConfig({
    host: 'example.test', port: 22, username: 'user'
  }), /hostKeySha256 is not configured/);

  const key = Buffer.from('test-host-key');
  const expected = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
  const config = SSHClient.getBaseConnectConfig({
    host: 'example.test', port: 22, username: 'user', hostKeySha256: expected
  });
  assert.equal(config.hostVerifier(key), true);
  assert.equal(config.hostVerifier(Buffer.from('different-key')), false);
});

test('ConfigManager should fail closed for unresolved environment variables and invalid regex', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ssh-config-test-'));
  try {
    const configPath = path.join(tempDir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({
      servers: {
        test: { host: '127.0.0.1', username: 'tester', password: '${MCP_SSH_TEST_MISSING_ENV}' }
      }
    }));
    assert.throws(() => new ConfigManager(configPath), /environment variable/);

    fs.writeFileSync(configPath, JSON.stringify({ commandBlacklist: ['['], servers: {} }));
    assert.throws(() => new ConfigManager(configPath), /invalid regular expression/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('ConfigManager requires per-server boolean Codex auto review opt-in', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ssh-auto-review-'));
  const configPath = path.join(tempDir, 'config.json');
  const server = { host: '127.0.0.1', username: 'tester', strictHostKeyChecking: false };
  try {
    for (const codexAutoReview of ['true', 1, null]) {
      fs.writeFileSync(configPath, JSON.stringify({ servers: { invalid: { ...server, codexAutoReview } } }));
      assert.throws(() => new ConfigManager(configPath), /codexAutoReview must be a boolean/);
    }
    fs.writeFileSync(configPath, JSON.stringify({ servers: {
      enabled: { ...server, codexAutoReview: true }, disabled: { ...server, codexAutoReview: false }, default: server
    } }));
    const manager = new ConfigManager(configPath);
    try {
      assert.equal(manager.getServerConfig('enabled')?.codexAutoReview, true);
      assert.equal(manager.getServerConfig('disabled')?.codexAutoReview, false);
      assert.equal(manager.getServerConfig('default')?.codexAutoReview, undefined);
    } finally { manager.close(); }
  } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
});

test('ConfigManager validates danger mode independently for each server', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ssh-danger-mode-'));
  const configPath = path.join(tempDir, 'config.json');
  const server = { host: 'localhost', username: 'tester', strictHostKeyChecking: false };
  try {
    for (const dangerMode of ['true', 1, null]) {
      fs.writeFileSync(configPath, JSON.stringify({ servers: { invalid: { ...server, dangerMode } } }));
      assert.throws(() => new ConfigManager(configPath), /dangerMode must be a boolean/);
    }
    fs.writeFileSync(configPath, JSON.stringify({ servers: {
      enabled: { ...server, dangerMode: true }, disabled: { ...server, dangerMode: false }, default: server
    } }));
    const manager = new ConfigManager(configPath);
    try {
      assert.equal(manager.getServerConfig('enabled').dangerMode, true);
      assert.equal(manager.getServerConfig('disabled').dangerMode, false);
      assert.equal(manager.getServerConfig('default').dangerMode, undefined);
    } finally { manager.close(); }
  } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
});

test('ConfigManager keeps hot reload working across atomic file replacements', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ssh-config-watch-'));
  const configPath = path.join(tempDir, 'config.json');
  const writeAtomic = (host) => {
    const temporaryPath = `${configPath}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify({
      servers: { test: { host, username: 'tester', strictHostKeyChecking: false } }
    }));
    fs.renameSync(temporaryPath, configPath);
  };
  writeAtomic('first.example');
  const manager = new ConfigManager(configPath);
  try {
    writeAtomic('second.example');
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(manager.getServerConfig('test')?.host, 'second.example');
    writeAtomic('third.example');
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(manager.getServerConfig('test')?.host, 'third.example');
  } finally {
    manager.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('batch argument errors identify the failed command index and field', async () => {
  const handlers = new ToolHandlers(createConfigManager());
  await assert.rejects(() => handlers.handleTool('execute_batch', {
    sessionId: 'test-session',
    commands: [{ name: 'hostname', arguments: {} }, { name: 'head', arguments: { lines: 1 } }]
  }), /commands\/1:.*missing required parameter "filePath"/);
});
