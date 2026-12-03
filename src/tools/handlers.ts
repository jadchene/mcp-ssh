import { SSHClient } from '../ssh.js';
import { ConfigManager, ServerConfig } from '../config.js';
import { SessionPool } from '../sessions.js';
import { SessionError } from '../session-error.js';
import type { SSHConnection } from '../ssh.js';
import { parseToolArguments } from './validation.js';
import { toolDefinitions } from './definitions.js';
import fs from 'node:fs';
import path from 'node:path';
import { FULL_ACCESS_WARNING } from '../danger-mode.js';

const WRITE_TOOLS = new Set([
  'execute_command',
  'upload_file',
  'download_file',
  'edit_text_file',
  'append_text_file',
  'touch',
  'mkdir',
  'mv',
  'cp',
  'replace_in_file',
  'rm_safe',
  'git_fetch',
  'git_pull',
  'git_switch',
  'docker_compose_up',
  'docker_compose_down',
  'docker_compose_stop',
  'docker_compose_restart',
  'docker_compose_pull',
  'docker_compose_exec',
  'docker_exec',
  'docker_pull',
  'docker_build',
  'docker_cp',
  'docker_stop',
  'docker_rm',
  'docker_start',
  'docker_restart',
  'docker_rmi',
  'docker_commit',
  'docker_load',
  'docker_save',
  'systemctl_restart',
  'systemctl_start',
  'systemctl_stop',
  'systemctl_enable',
  'systemctl_disable',
  'firewall_cmd',
  'kill_process',
  'chmod',
  'chown',
  'ln',
  'tar_create',
  'tar_extract',
  'zip',
  'unzip',
  'curl_http'
]);

const READ_TOOLS = new Set([
  'connect', 'disconnect',
  'list_servers', 'ping_server', 'list_working_directories', 'check_dependencies',
  'get_system_info', 'hostname', 'id', 'uname', 'uptime', 'free', 'env', 'pwd', 'cd', 'echo',
  'll', 'cat', 'head', 'tail', 'sed', 'grep', 'grep_r', 'find',
  'git_status', 'git_branch', 'git_log',
  'docker_compose_logs', 'docker_compose_ps', 'docker_compose_config',
  'docker_ps', 'docker_images', 'docker_inspect', 'docker_stats', 'docker_logs',
  'systemctl_status', 'ip_addr', 'ip_route', 'mount', 'journalctl', 'netstat', 'ss',
  'ping_host', 'traceroute', 'nslookup', 'dig', 'nvidia_smi', 'ps', 'pgrep',
  'df_h', 'df_inode', 'du_sh', 'which', 'lsof', 'file', 'stat'
]);

for (const { name } of toolDefinitions) {
  if (name === 'execute_batch') continue;
  if (WRITE_TOOLS.has(name) === READ_TOOLS.has(name)) {
    throw new Error(`Tool effect classification is missing or ambiguous for '${name}'.`);
  }
}

function isWriteTool(name: string): boolean {
  if (!WRITE_TOOLS.has(name) && !READ_TOOLS.has(name)) throw new Error(`Unknown tool effect for '${name}'.`);
  return WRITE_TOOLS.has(name);
}

const DEFAULT_BLACKLIST = [
  /rm\s+-(rf|fr|r|f)\s+\//i,
  /rm\s+-(rf|fr|r|f)\s+\*/i,
  /mkfs/i,
  /dd\s+if=/i,
  />\s*\/dev\/sd[a-z]/i,
  /shutdown/i,
  /reboot/i
];

// 自由命令可包含管道；结构化参数另行限制单个竖线。
const FORBIDDEN_SHELL_CONTROL = /&&|\|\||[;`<>\r\n]|\$\(/;
const RM_COMMAND = /(?:^|[\s'"()|])(?:command\s+|sudo\s+)?rm(?:[\s|]|$)/i;

/** 仅在内置删除检查中忽略 grep 的引号参数；其他命令的参数可能包含待执行的脚本。 */
function invokesRm(command: string): boolean {
  if (!RM_COMMAND.test(command)) return false;
  const words = /[ \t]+|\||(?:\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|[^ \t|'"\\])+/gy;
  let atCommandStart = true;
  let grep = false;
  let position = 0;
  const inspected = [];
  while (position < command.length) {
    const match = words.exec(command);
    if (!match) return true;
    position = words.lastIndex;
    const word = match[0];
    if (word === '|') {
      atCommandStart = true;
      grep = false;
    } else if (!/^[ \t]/.test(word) && atCommandStart) {
      grep = word === 'grep';
      atCommandStart = false;
    }
    inspected.push(grep && /^(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*")$/.test(word) ? "''" : word);
  }
  return RM_COMMAND.test(inspected.join(''));
}

interface OperationConfirmationPreview {
  tool: string;
  /** 实际工具参数，供自动审批审阅。 */
  arguments: Record<string, unknown>;
  /** 本次操作所属服务器是否显式启用 Codex 自动审批。 */
  codexAutoReview: boolean;
  /** 当前调用的原始客户端身份，不跨调用共享。 */
  clientInfo?: unknown;
  server: string;
  riskLevel: 'normal' | 'high' | 'critical';
  riskDetails: string;
  operation: string;
  message: string;
}

type InteractiveConfirmation = (
  preview: OperationConfirmationPreview
) => Promise<'yes' | 'no' | 'unavailable'>;

export class ToolHandlers {
  constructor(
    private configManager: ConfigManager,
    private interactiveConfirmation?: InteractiveConfirmation,
    private sessions = new SessionPool(configManager)
  ) {}

  /** 供服务日志和警告定位会话服务器。 */
  public getSessionServerAlias(sessionId: string): string | undefined { return this.sessions.getAlias(sessionId); }

  /** 服务关闭时释放全部会话。 */
  public close(): void { this.sessions.close(); }

  /**
   * Build regex list from config patterns using case-insensitive matching to keep
   * behavior aligned with the existing blacklist implementation.
   */
  private compileUserPatterns(patterns: string[]): RegExp[] {
    return patterns.map((pattern) => new RegExp(pattern, 'i'));
  }

  private getServerConfig(alias: string): ServerConfig {
    const config = this.configManager.getServerConfig(alias);
    if (!config) {
      throw new Error(`Server alias '${alias}' not found in configuration.`);
    }
    return config;
  }

  private resolveCwd(srv: ServerConfig, cwd?: string): string | undefined {
    if (!cwd) return undefined;
    if (srv.workingDirectories && Object.hasOwn(srv.workingDirectories, cwd)) {
      return srv.workingDirectories[cwd].path;
    }
    return cwd;
  }

  /**
   * Escape arbitrary text as a single POSIX shell argument to avoid command
   * injection through built-in tool parameters.
   */
  private shellEscape(value: string): string {
    return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
  }

  /** 普通模式下允许一条前台管道，多个独立步骤通过批次执行。 */
  private validateSingleCommand(command: string) {
    if (FORBIDDEN_SHELL_CONTROL.test(command)) {
      throw new Error('Expected a single command or pipeline without chaining, redirection, substitution, or newlines. Use execute_batch for independent steps.');
    }
  }

  /**
   * Validate free-form option fragments that intentionally allow spaces but must
   * never introduce shell control syntax.
   */
  private validateShellFragment(value: string, fieldName: string) {
    if (value.includes('|') || FORBIDDEN_SHELL_CONTROL.test(value)) {
      throw new Error(`${fieldName} contains forbidden shell control characters.`);
    }
  }

  /**
   * Validate one shell token that is expected to remain a single argument.
   */
  private validateShellToken(value: string, fieldName: string) {
    if (/\s/.test(value)) {
      throw new Error(`${fieldName} must be a single token without spaces.`);
    }
    this.validateShellFragment(value, fieldName);
  }

  private shellEscapeList(values: string[]): string {
    return values.map((value) => this.shellEscape(value)).join(' ');
  }

  private validateTokenArray(values: string[] | undefined, fieldName: string) {
    for (const [index, value] of (values || []).entries()) {
      this.validateShellToken(value, `${fieldName}[${index}]`);
    }
  }

  /**
   * Validate positive line counts for text inspection helpers.
   */
  private validatePositiveInteger(value: any, fieldName: string) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`${fieldName} must be a positive integer.`);
    }
  }

  private escapePerlEnvBase64(value: string): string {
    return Buffer.from(value).toString('base64');
  }

  private checkBlacklist(command: string, inspectQuotedPayloads = false) {
    const userBlacklist = this.compileUserPatterns(this.configManager.getGlobalBlacklist());
    const normalizedCommand = inspectQuotedPayloads ? command : this.stripQuotedLiterals(command);

    // Free-form execution must use rm_safe for deletion. Blocking the rm
    // executable itself avoids flag spelling/order and interpreter-wrapper
    // bypasses such as `rm --recursive --force /` or `sh -c 'rm -rf /'`.
    if (inspectQuotedPayloads && invokesRm(command)) {
      throw new Error(`Security Violation: execute_command cannot invoke rm; use rm_safe.`);
    }

    for (const pattern of DEFAULT_BLACKLIST) {
      if (pattern.test(normalizedCommand)) {
        throw new Error(`Security Violation: Prohibited pattern: ${pattern.toString()}`);
      }
    }

    for (const pattern of userBlacklist) {
      if (pattern.test(command)) {
        throw new Error(`Security Violation: Prohibited pattern: ${pattern.toString()}`);
      }
    }
  }

  /**
   * Remove quoted literal payloads before evaluating built-in default blacklist
   * rules so escaped user arguments do not look like executable shell syntax.
   */
  private stripQuotedLiterals(command: string): string {
    return command
      .replace(/'[^']*'/g, "''")
      .replace(/"([^"\\]|\\.)*"/g, '""');
  }

  /**
   * Whitelisted execute_command payloads can bypass the confirmation flow, but
   * they still must pass blacklist validation first.
   */
  private isCommandWhitelisted(command: string): boolean {
    const userWhitelist = this.compileUserPatterns(this.configManager.getGlobalWhitelist());
    return userWhitelist.some((pattern) => pattern.test(command));
  }

  /**
   * Resolve the exact shell command string that will be executed for command-based
   * tools so that security rules operate on the same final text.
   */
  private getExecutableCommand(name: string, params: any, srv?: ServerConfig): string {
    let command = this.getCommandForTool(name, params, srv);
    if (!command) return '';
    if (params.grep) {
      this.validateShellFragment(params.grep, 'grep');
      command += ` | grep -E ${this.shellEscape(params.grep)}`;
    }
    return command;
  }

  /**
   * Determine whether the current tool invocation still needs confirmation after
   * command whitelist rules are applied to the final executable command.
   */
  private requiresConfirmation(name: string, params: any, srv: ServerConfig): boolean {
    if (name !== 'execute_batch') {
      if (!isWriteTool(name)) return false;
      const command = this.getExecutableCommand(name, params, srv);
      return command ? !this.isCommandWhitelisted(command) : true;
    }

    return params.commands?.some((cmd: any) => {
      if (!isWriteTool(cmd.name)) return false;
      const command = this.getExecutableCommand(cmd.name, cmd.arguments, srv);
      return command ? !this.isCommandWhitelisted(command) : true;
    }) ?? false;
  }

  /**
   * Determine whether a tool invocation is fundamentally a write action,
   * regardless of whether whitelist rules later skip manual confirmation.
   */
  private isWriteToolCall(name: string, params: any): boolean {
    if (name !== 'execute_batch') {
      return isWriteTool(name);
    }

    return params.commands?.some((cmd: any) => isWriteTool(cmd.name)) ?? false;
  }

  /**
   * Apply blacklist validation to every command-bearing tool invocation before
   * confirmation and execution.
   */
  private validateToolCommand(name: string, params: any, srv: ServerConfig) {
    if (name === 'execute_command') {
      const unquoted = this.stripQuotedLiterals(params.command);
      if (/(^|[^&<>])&([^&>]|$)/.test(unquoted)) throw new Error('Background shell jobs are not supported in persistent sessions. Use foreground commands.');
    }
    if (name === 'execute_command' && srv.dangerMode !== true) {
      this.validateSingleCommand(params.command);
    }
    if ((name === 'netstat' || name === 'ss') && Array.isArray(params.args)) {
      this.validateTokenArray(params.args, `${name}.args`);
    }
    if ((name === 'head' || name === 'tail') && params.lines !== undefined) {
      this.validatePositiveInteger(params.lines, `${name}.lines`);
    }
    if (name === 'find' && params.maxDepth !== undefined) {
      this.validatePositiveInteger(params.maxDepth, 'find.maxDepth');
    }
    if (name === 'sed') {
      this.validatePositiveInteger(params.startLine, 'sed.startLine');
      this.validatePositiveInteger(params.endLine, 'sed.endLine');
      if (params.endLine < params.startLine) {
        throw new Error(`sed.endLine must be greater than or equal to sed.startLine.`);
      }
    }
    if (name === 'docker_exec' && Array.isArray(params.args)) {
      for (const [index, arg] of params.args.entries()) {
        this.validateShellFragment(arg, `docker_exec.args[${index}]`);
      }
    }
    if (name === 'docker_compose_exec' && Array.isArray(params.args)) {
      for (const [index, arg] of params.args.entries()) {
        this.validateShellFragment(arg, `docker_compose_exec.args[${index}]`);
      }
    }
    if (name === 'docker_build') {
      if (params.tag) {
        this.validateShellToken(params.tag, 'docker_build.tag');
      }
      for (const [index, buildArg] of (params.buildArgs || []).entries()) {
        this.validateShellFragment(buildArg, `docker_build.buildArgs[${index}]`);
      }
    }
    if ((name === 'tar_create' || name === 'zip') && Array.isArray(params.sourcePaths)) {
      if (params.sourcePaths.length === 0) {
        throw new Error(`${name}.sourcePaths must contain at least one path.`);
      }
    }
    if (name === 'curl_http') {
      this.validateShellToken(String(params.method || 'GET').toUpperCase(), 'curl_http.method');
      for (const [index, header] of (params.headers || []).entries()) {
        this.validateShellFragment(header, `curl_http.headers[${index}]`);
      }
    }
    const command = this.getExecutableCommand(name, params, srv);
    if (command && srv.dangerMode !== true) {
      this.checkBlacklist(command, name === 'execute_command');
    }
  }

  private getCommandForTool(name: string, params: any, srv?: ServerConfig): string {
    switch (name) {
      case 'get_system_info': return 'echo "USER: $(whoami)"; echo "UPTIME: $(uptime)"; echo "KERNEL: $(uname -a)"; echo "MEMORY:"; free -m';
      case 'hostname': return 'hostname';
      case 'id': return 'id';
      case 'uname': return `uname ${params.all === false ? '-s' : '-a'}`;
      case 'uptime': return 'uptime';
      case 'free': return 'free -m';
      case 'env': return 'env';
      case 'check_dependencies': return `for cmd in ${params.commands.map((cmd: string) => this.shellEscape(cmd)).join(' ')}; do which "$cmd" || echo "$cmd not found"; done`;
      case 'pwd': return 'pwd';
      case 'cd': return `cd -- ${this.shellEscape(srv ? this.resolveCwd(srv, params.path)! : params.path)}`;
      case 'll': return `ls -l${params.all ? 'a' : ''}`;
      case 'cat': return `cat ${this.shellEscape(params.filePath)}`;
      case 'head': return `head -n ${params.lines || 40} ${this.shellEscape(params.filePath)}`;
      case 'tail': return `tail -n ${params.lines || 50} ${this.shellEscape(params.filePath)}`;
      case 'sed': return `sed -n '${params.startLine},${params.endLine}p' ${this.shellEscape(params.filePath)}`;
      case 'grep': return `grep ${params.ignoreCase ? '-inE' : '-nE'} ${this.shellEscape(params.pattern)} ${this.shellEscape(params.filePath)}`;
      case 'grep_r': {
        const includeArgs = (params.include || []).map((value: string) => ` --include ${this.shellEscape(value)}`).join('');
        const excludeDirArgs = (params.excludeDir || []).map((value: string) => ` --exclude-dir ${this.shellEscape(value)}`).join('');
        const contextArgs = params.context !== undefined
          ? ` -C ${params.context}`
          : `${params.beforeContext !== undefined ? ` -B ${params.beforeContext}` : ''}${params.afterContext !== undefined ? ` -A ${params.afterContext}` : ''}`;
        return `grep ${params.ignoreCase ? '-RinE' : '-RnE'}${contextArgs}${includeArgs}${excludeDirArgs} ${this.shellEscape(params.pattern)} ${this.shellEscape(params.path)}`;
      }
      case 'edit_text_file':
        const edB64 = Buffer.from(params.content).toString('base64');
        return `printf '%s' ${this.shellEscape(edB64)} | base64 -d > ${this.shellEscape(params.filePath)}`;
      case 'append_text_file':
        const appendB64 = Buffer.from(params.content).toString('base64');
        return `printf '%s' ${this.shellEscape(appendB64)} | base64 -d >> ${this.shellEscape(params.filePath)}`;
      case 'touch': return `touch ${this.shellEscape(params.filePath)}`;
      case 'mkdir': return `mkdir ${params.parents ? '-p ' : ''}${this.shellEscape(params.path)}`;
      case 'mv': return `mv ${params.force ? '-f ' : ''}${this.shellEscape(params.source)} ${this.shellEscape(params.destination)}`;
      case 'cp': return `cp ${(params.recursive ? '-r ' : '') + (params.preserve ? '-p ' : '')}${this.shellEscape(params.source)} ${this.shellEscape(params.destination)}`;
      case 'replace_in_file': {
        const searchB64 = this.escapePerlEnvBase64(params.search);
        const replaceB64 = this.escapePerlEnvBase64(params.replace);
        const replaceFlag = params.replaceAll === false ? '' : 'g';
        return `SEARCH_B64=${this.shellEscape(searchB64)} REPLACE_B64=${this.shellEscape(replaceB64)} perl -0i -M MIME::Base64 -pe ${this.shellEscape(`BEGIN { $s = decode_base64($ENV{SEARCH_B64}); $r = decode_base64($ENV{REPLACE_B64}); } s/\\Q$s\\E/$r/${replaceFlag}`)} ${this.shellEscape(params.filePath)}`;
      }
      case 'rm_safe':
        if (!srv) throw new Error(`RM_SAFE: Server context is required.`);
        return this.buildSafeRemoveCommand(srv, params.path, params.recursive);
      case 'echo': return `echo ${this.shellEscape(params.text)}`;
      case 'find':
        return `find ${this.shellEscape(params.path)}${params.maxDepth !== undefined ? ` -maxdepth ${params.maxDepth}` : ''}${params.type ? ` -type ${params.type}` : ''}${params.name ? ` -name ${this.shellEscape(params.name)}` : ''}${params.pathPattern ? ` -path ${this.shellEscape(params.pathPattern)}` : ''}`;
      case 'git_status': return 'git status';
      case 'git_fetch': return `git fetch ${params.all ? '--all ' : ''}${params.prune ? '--prune' : ''}`.trim();
      case 'git_pull': return 'git pull --no-edit';
      case 'git_switch':
        if (params.create) {
          return `git switch -c ${this.shellEscape(params.branch)}${params.startPoint ? ` ${this.shellEscape(params.startPoint)}` : ''}`;
        }
        if (params.startPoint) {
          throw new Error(`git_switch.startPoint is only valid when create=true.`);
        }
        return `git switch ${this.shellEscape(params.branch)}`;
      case 'git_branch': return `git branch ${params.all ? '-a ' : ''}${params.verbose ? '-v' : ''}`.trim();
      case 'git_log': return `git log ${params.oneline === false ? '' : '--oneline '}-n ${params.maxCount || 20}${params.path ? ` -- ${this.shellEscape(params.path)}` : ''}`.trim();
      case 'execute_command': return params.command;
      case 'docker_compose_up': return 'docker-compose up -d';
      case 'docker_compose_down': return 'docker-compose down --remove-orphans';
      case 'docker_compose_stop': return 'docker-compose stop';
      case 'docker_compose_logs': return `docker-compose logs -n ${params.lines || 100}`;
      case 'docker_compose_restart': return 'docker-compose restart';
      case 'docker_compose_pull': return `docker-compose pull${params.service ? ` ${this.shellEscape(params.service)}` : ''}`;
      case 'docker_compose_ps': return `docker-compose ps${params.service ? ` ${this.shellEscape(params.service)}` : ''}`;
      case 'docker_compose_config': return 'docker-compose config';
      case 'docker_compose_exec':
        return `docker-compose exec -T${params.user ? ` --user ${this.shellEscape(params.user)}` : ''} ${this.shellEscape(params.service)} ${this.shellEscape(params.command)}${params.args?.length ? ` ${this.shellEscapeList(params.args)}` : ''}`;
      case 'docker_ps': return 'docker ps';
      case 'docker_images': return 'docker images';
      case 'docker_exec':
        return `docker exec${params.user ? ` --user ${this.shellEscape(params.user)}` : ''}${params.workdir ? ` --workdir ${this.shellEscape(params.workdir)}` : ''} ${this.shellEscape(params.container)} ${this.shellEscape(params.command)}${params.args?.length ? ` ${this.shellEscapeList(params.args)}` : ''}`;
      case 'docker_inspect':
        return `docker inspect${params.format ? ` --format ${this.shellEscape(params.format)}` : ''} ${this.shellEscape(params.target)}`;
      case 'docker_stats':
        return `docker stats ${params.noStream === false ? '' : '--no-stream '}${params.container ? this.shellEscape(params.container) : ''}`.trim();
      case 'docker_pull': return `docker pull ${this.shellEscape(params.image)}`;
      case 'docker_cp': return `docker cp ${this.shellEscape(params.source)} ${this.shellEscape(params.destination)}`;
      case 'docker_stop': return `docker stop ${this.shellEscape(params.container)}`;
      case 'docker_rm': return `docker rm ${this.shellEscape(params.container)}`;
      case 'docker_start': return `docker start ${this.shellEscape(params.container)}`;
      case 'docker_restart': return `docker restart ${this.shellEscape(params.container)}`;
      case 'docker_rmi': return `docker rmi ${this.shellEscape(params.image)}`;
      case 'docker_commit': return `docker commit ${this.shellEscape(params.container)} ${this.shellEscape(params.repository)}`;
      case 'docker_logs': return `docker logs -n ${params.lines || 100} ${this.shellEscape(params.container)}`;
      case 'docker_load': return `docker load -i ${this.shellEscape(params.path)}`;
      case 'docker_save': return `docker save -o ${this.shellEscape(params.path)} ${this.shellEscape(params.image)}`;
      case 'docker_build': {
        const buildArgs = (params.buildArgs || []).map((value: string) => ` --build-arg ${this.shellEscape(value)}`).join('');
        return `docker build${params.tag ? ` -t ${this.shellEscape(params.tag)}` : ''}${params.dockerfile ? ` -f ${this.shellEscape(params.dockerfile)}` : ''}${params.noCache ? ' --no-cache' : ''}${params.networkHost ? ' --network=host' : ''}${buildArgs} ${this.shellEscape(params.context)}`;
      }
      case 'systemctl_status': return `systemctl status ${this.shellEscape(params.service)}`;
      case 'systemctl_restart': return `systemctl restart ${this.shellEscape(params.service)}`;
      case 'systemctl_start': return `systemctl start ${this.shellEscape(params.service)}`;
      case 'systemctl_stop': return `systemctl stop ${this.shellEscape(params.service)}`;
      case 'systemctl_enable': return `systemctl enable ${this.shellEscape(params.service)}`;
      case 'systemctl_disable': return `systemctl disable ${this.shellEscape(params.service)}`;
      case 'ip_addr': return 'ip addr';
      case 'ip_route': return 'ip route';
      case 'mount': return 'mount';
      case 'journalctl':
        return `journalctl --no-pager${params.unit ? ` -u ${this.shellEscape(params.unit)}` : ''}${params.priority ? ` -p ${this.shellEscape(params.priority)}` : ''}${params.since ? ` --since ${this.shellEscape(params.since)}` : ''}${params.until ? ` --until ${this.shellEscape(params.until)}` : ''}${params.follow ? ' -f' : ''} -n ${params.lines || 100}`;
      case 'firewall_cmd':
        return this.buildFirewallCommand(params);
      case 'netstat':
        return `netstat ${(params.args && params.args.length > 0) ? params.args.join(' ') : '-tuln'}`;
      case 'ss':
        return `ss ${(params.args && params.args.length > 0) ? params.args.join(' ') : '-tuln'}`;
      case 'ping_host':
        return `ping -c ${params.count || 4} ${this.shellEscape(params.host)}`;
      case 'traceroute':
        return `traceroute${params.maxHops ? ` -m ${params.maxHops}` : ''} ${this.shellEscape(params.host)}`;
      case 'nslookup':
        return `nslookup ${this.shellEscape(params.host)}${params.server ? ` ${this.shellEscape(params.server)}` : ''}`;
      case 'dig':
        return `dig ${this.shellEscape(params.host)}${params.recordType ? ` ${this.shellEscape(params.recordType)}` : ''}${params.server ? ` ${this.shellEscape(`@${params.server}`)}` : ''}`;
      case 'curl_http': {
        const method = String(params.method || 'GET').toUpperCase();
        const headerArgs = (params.headers || []).map((header: string) => ` -H ${this.shellEscape(header)}`).join('');
        const common = `curl -X ${method}${params.followRedirects ? ' -L' : ''}${params.timeoutSeconds ? ` --max-time ${params.timeoutSeconds}` : ''}${headerArgs} ${this.shellEscape(params.url)}`;
        if (params.body !== undefined) {
          const bodyB64 = Buffer.from(params.body).toString('base64');
          return `printf '%s' ${this.shellEscape(bodyB64)} | base64 -d | ${common} --data-binary @-`;
        }
        return common;
      }
      case 'df_h': return 'df -h';
      case 'df_inode': return 'df -i';
      case 'du_sh': return `du -sh ${this.shellEscape(params.path)}`;
      case 'which': return `which ${this.shellEscape(params.commandName)}`;
      case 'lsof':
        return `lsof${params.path ? ` ${this.shellEscape(params.path)}` : ''}${params.process ? ` -c ${this.shellEscape(params.process)}` : ''}${params.port !== undefined ? ` -i :${params.port}` : ''}`;
      case 'file': return `file ${this.shellEscape(params.path)}`;
      case 'stat': return `stat ${this.shellEscape(params.filePath)}`;
      case 'nvidia_smi': return 'nvidia-smi';
      case 'ps': return 'ps aux';
      case 'pgrep': return `pgrep ${params.fullCommand ? '-af ' : '-a '}${this.shellEscape(params.pattern)}`;
      case 'kill_process': return `kill -s ${this.shellEscape(params.signal || 'TERM')} ${params.pid}`;
      case 'chmod': return `chmod ${params.recursive ? '-R ' : ''}${this.shellEscape(params.mode)} ${this.shellEscape(params.path)}`;
      case 'chown': return `chown ${params.recursive ? '-R ' : ''}${this.shellEscape(params.owner)} ${this.shellEscape(params.path)}`;
      case 'ln': return `ln ${params.symbolic === false ? '' : '-s '}${params.force ? '-f ' : ''}${this.shellEscape(params.target)} ${this.shellEscape(params.linkPath)}`;
      case 'tar_create':
        return `tar ${params.gzip ? '-czf' : '-cf'} ${this.shellEscape(params.outputPath)} ${this.shellEscapeList(params.sourcePaths)}`;
      case 'tar_extract': {
        return `mkdir -p ${this.shellEscape(params.destination)} && tar ${params.gzip ? '-xzf' : '-xf'} ${this.shellEscape(params.archivePath)} -C ${this.shellEscape(params.destination)}`;
      }
      case 'zip':
        return `zip ${params.recursive === false ? '' : '-r '}${this.shellEscape(params.outputPath)} ${this.shellEscapeList(params.sourcePaths)}`.trim();
      case 'unzip':
        return `mkdir -p ${this.shellEscape(params.destination)} && unzip ${params.overwrite ? '-o ' : '-n '}${this.shellEscape(params.archivePath)} -d ${this.shellEscape(params.destination)}`;
      default: return '';
    }
  }

  /**
   * Build firewall-cmd from structured inputs so the service controls the final
   * command shape instead of accepting a free-form shell fragment.
   */
  private buildFirewallCommand(params: any): string {
    const parts = ['firewall-cmd'];

    if (params.zone) {
      this.validateShellToken(params.zone, 'firewall_cmd.zone');
      parts.push(`--zone=${params.zone}`);
    }

    if (params.permanent) {
      parts.push('--permanent');
    }

    switch (params.action) {
      case 'reload':
        parts.push('--reload');
        break;
      case 'list': {
        const listTarget = params.listTarget || 'ports';
        const targetMap: Record<string, string> = {
          ports: '--list-ports',
          services: '--list-services',
          all: '--list-all'
        };
        const targetFlag = targetMap[listTarget];
        if (!targetFlag) {
          throw new Error(`Unsupported firewall_cmd.listTarget: ${listTarget}`);
        }
        parts.push(targetFlag);
        break;
      }
      case 'add-port':
      case 'remove-port': {
        if (!params.port) {
          throw new Error(`firewall_cmd action '${params.action}' requires 'port'.`);
        }
        this.validateShellToken(params.port, 'firewall_cmd.port');
        const flag = params.action === 'add-port' ? '--add-port' : '--remove-port';
        parts.push(`${flag}=${params.port}`);
        break;
      }
      default:
        throw new Error(`Unsupported firewall_cmd action: ${params.action}`);
    }

    return parts.join(' ');
  }

  private getConfirmationRiskLevel(name: string, params: any): 'normal' | 'high' | 'critical' {
    if (name === 'execute_batch') {
      const levels = (params.commands || []).map((cmd: any) =>
        this.getConfirmationRiskLevel(cmd.name, cmd.arguments)
      );
      if (levels.includes('critical')) return 'critical';
      if (levels.includes('high')) return 'high';
      return 'normal';
    }

    if (new Set(['rm_safe', 'docker_rm', 'docker_rmi', 'kill_process']).has(name)) {
      return 'critical';
    }
    if (new Set([
      'execute_command', 'edit_text_file', 'append_text_file', 'replace_in_file',
      'mv', 'cp', 'docker_compose_down', 'docker_compose_stop', 'docker_stop',
      'systemctl_stop', 'systemctl_disable', 'firewall_cmd', 'chmod', 'chown'
    ]).has(name)) {
      return 'high';
    }
    return 'normal';
  }

  private buildConfirmationOperation(name: string, params: any, srv: ServerConfig): string {
    if (name === 'execute_batch') {
      return (params.commands || []).map((cmd: any, index: number) => {
        const command = this.getExecutableCommand(cmd.name, cmd.arguments, srv);
        return `${index + 1}. ${command || `${cmd.name}: ${JSON.stringify(cmd.arguments)}`}`;
      }).join('\n');
    }

    const command = this.getExecutableCommand(name, params, srv);
    if (command) return command;
    if (name === 'upload_file') {
      return `Upload local file ${params.localPath} to remote path ${params.remotePath}`;
    }
    if (name === 'download_file') {
      return `Download remote file ${params.remotePath} to local path ${params.localPath}`;
    }
    return `${name}: ${JSON.stringify(params)}`;
  }

  private buildConfirmationPreview(
    name: string,
    serverAlias: string,
    params: any,
    requestArguments: Record<string, unknown>,
    srv: ServerConfig,
    clientInfo?: unknown,
    currentDirectory?: string
  ): OperationConfirmationPreview {
    const riskLevel = this.getConfirmationRiskLevel(name, params);
    const operation = this.buildConfirmationOperation(name, params, srv);
    const riskDetails = riskLevel === 'critical'
      ? 'This operation can delete data, containers, images, or processes.'
      : riskLevel === 'high'
        ? 'This operation can modify files, services, permissions, or remote system state.'
        : 'This operation changes state but no destructive pattern was detected.';
    return {
      tool: name,
      arguments: structuredClone(requestArguments),
      codexAutoReview: srv.codexAutoReview === true,
      clientInfo,
      server: serverAlias,
      riskLevel,
      riskDetails,
      operation,
      message:
        `Review this SSH operation before execution.\n\n` +
        `Server: ${serverAlias} (${srv.host})\n` +
        `Session: ${params.sessionId}\n` +
        `Current directory: ${currentDirectory}\n` +
        (params.cwd ? `Requested directory: ${this.resolveCwd(srv, params.cwd)}\n` : '') +
        `Tool: ${name}\n` +
        `Risk Level: ${riskLevel.toUpperCase()}\n` +
        `Risk Details: ${riskDetails}\n\n` +
        `Command or operation to execute:\n${operation}\n\n` +
        `Accept to execute this exact operation; decline or cancel to leave it unexecuted.`
    };
  }

  public async handleTool(name: string, requestArguments: any, clientInfo?: unknown): Promise<any> {
    const args = parseToolArguments(name, requestArguments);

    if (name === 'list_servers') {
      const servers = this.configManager.getAllServers();
      return { servers: Object.entries(servers).filter(([, info]) => info.enable !== false).map(([alias, info]) => ({
        serverAlias: alias, host: info.host, description: info.desc ?? null, enable: info.enable !== false,
        ...(info.dangerMode === true ? { dangerMode: true, warning: FULL_ACCESS_WARNING } : {})
      })) };
    }

    if (name === 'connect') return this.sessions.connect(args.serverAlias);
    if (name === 'disconnect') return this.sessions.disconnect(args.sessionId);
    if (name === 'list_working_directories') {
      const server = this.getServerConfig(args.serverAlias);
      if (server.enable === false) throw new SessionError('SERVER_DISABLED', `Server '${args.serverAlias}' is disabled.`);
      if (!server.workingDirectories || !Object.keys(server.workingDirectories).length) return `No directory mappings for '${args.serverAlias}'.`;
      return `Working Directories for [${args.serverAlias}]:\n` + Object.entries(server.workingDirectories)
        .map(([alias, info]) => `  - ${alias}: ${info.path} (${info.desc})`).join('\n');
    }

    const { sessionId, ...params } = args;
    const context = this.sessions.get(sessionId);
    const { serverAlias, server: srv } = context;
    const timeout = this.configManager.getDefaultTimeout();

    if (name === 'rm_safe' && srv.dangerMode !== true) this.validateDeletePath(srv, params.path);

    this.validateToolCommand(name, params, srv);

    if (name === 'execute_batch') {
      for (const cmd of params.commands || []) {
        if (cmd.name === 'rm_safe' && srv.dangerMode !== true) this.validateDeletePath(srv, cmd.arguments.path);
        this.validateToolCommand(cmd.name, cmd.arguments, srv);
      }
    }

    // --- Confirmation Logic ---
    const isWriteToolCall = this.isWriteToolCall(name, params);
    const isWriteAction = srv.dangerMode !== true && this.requiresConfirmation(name, params, srv);

    if (isWriteToolCall && srv.readOnly && srv.dangerMode !== true) {
      throw new Error(`Server '${serverAlias}' is read-only.`);
    }
    if (srv.dangerMode !== true && (name === 'upload_file' || name === 'download_file')) {
      this.resolveAllowedLocalPath(params.localPath, name === 'upload_file');
    }

    if (isWriteAction) {
      const currentDirectory = await this.sessions.inspectDirectory(sessionId);
      const preview = this.buildConfirmationPreview(name, serverAlias, args, requestArguments, srv, clientInfo, currentDirectory);
      let interactiveDecision: 'yes' | 'no' | 'unavailable' = 'unavailable';
      if (this.interactiveConfirmation) {
        try {
          interactiveDecision = await this.interactiveConfirmation(preview);
        } catch {
          interactiveDecision = 'unavailable';
        }
      }
      if (interactiveDecision === 'no') {
        throw new Error('The user explicitly rejected this SSH operation. The command or operation was not executed.');
      }
      if (interactiveDecision !== 'yes') {
        throw new Error('This SSH operation requires interactive elicitation, but the MCP client does not support it or the elicitation request failed. The operation was not executed.');
      }
    }

    // 审批等待不冻结过期或权限，执行前重新检查目标与当前规则。
    const latest = this.sessions.get(sessionId);
    if (isWriteAction && JSON.stringify(srv) !== JSON.stringify(latest.server)) throw new SessionError('SESSION_CHANGED', 'Server policy changed during approval; review and retry.');
    if (latest.server.dangerMode !== true && latest.server.readOnly && isWriteToolCall) throw new Error(`Server '${serverAlias}' is read-only.`);
    this.validateToolCommand(name, params, latest.server);
    for (const cmd of name === 'execute_batch' ? params.commands : []) {
      if (cmd.name === 'rm_safe' && latest.server.dangerMode !== true) this.validateDeletePath(latest.server, cmd.arguments.path);
      this.validateToolCommand(cmd.name, cmd.arguments, latest.server);
    }
    if (name === 'rm_safe' && latest.server.dangerMode !== true) this.validateDeletePath(latest.server, params.path);
    if (!isWriteAction && latest.server.dangerMode !== true && this.requiresConfirmation(name, params, latest.server)) {
      throw new SessionError('SESSION_CHANGED', 'Approval policy changed; review and retry this operation.');
    }
    return this.sessions.use(sessionId, (connection) => this.executeTool(name, params, latest.server, connection, timeout), isWriteAction ? context.revision : undefined);
  }

  /** 仅使用池中的连接执行，批次共享当前 Shell 状态。 */
  private async executeTool(name: string, params: any, srv: ServerConfig, connection: SSHConnection, timeout: number): Promise<any> {
    if (name === 'ping_server') {
      const result = await SSHClient.executeCommand(connection, ':', undefined, timeout);
      if (result.code !== 0) throw new Error('Session probe failed.');
      return 'Session is connected.';
    }
    if (name === 'execute_batch') {
      const commands: any[] = params.commands;
      const results: string[] = [];
      if (params.cwd) {
        const change = await SSHClient.executeCommand(connection, ':', this.resolveCwd(srv, params.cwd), timeout);
        if (change.code !== 0) throw new Error(`Cannot change batch directory: ${change.stderr}`);
      }
      for (const cmd of commands) {
        let cmdStr = this.getExecutableCommand(cmd.name, cmd.arguments, srv);
        if (cmd.name === 'ping_server') cmdStr = ':';
        if (!cmdStr) throw new Error(`Tool '${cmd.name}' is not supported in a batch.`);
        const res = await SSHClient.executeCommand(connection, cmdStr, this.resolveCwd(srv, cmd.arguments.cwd), timeout);
        results.push(`[${cmd.name}]\n${res.stdout}${res.stderr ? '\n[STDERR]\n' + res.stderr : ''}${res.code ? '\n[Exited with code ' + res.code + ']' : ''}`);
      }
      return results.join('\n\n---\n\n');
    }

    const cwd = this.resolveCwd(srv, params.cwd);

    if (name === 'upload_file') {
      const localPath = srv.dangerMode === true ? path.resolve(params.localPath) : this.resolveAllowedLocalPath(params.localPath, true);
      await SSHClient.uploadFile(connection, localPath, await this.resolveRemotePath(connection, params.remotePath, timeout), timeout);
      return `Successfully uploaded ${params.localPath} to ${params.remotePath}`;
    }
    if (name === 'download_file') {
      const localPath = srv.dangerMode === true ? path.resolve(params.localPath) : this.resolveAllowedLocalPath(params.localPath, false);
      await SSHClient.downloadFile(connection, await this.resolveRemotePath(connection, params.remotePath, timeout), localPath, timeout);
      return `Successfully downloaded ${params.remotePath} to ${params.localPath}`;
    }

    let commandToRun = this.getExecutableCommand(name, params, srv);
    if (commandToRun) {
      const res = await SSHClient.executeCommand(connection, commandToRun, cwd, timeout);
      let out = res.stdout;
      if (res.stderr) out += `\n[STDERR]\n${res.stderr}`;
      if (res.code !== 0 && res.code !== null && !params.grep) out += `\n[Exited with code ${res.code}]`;
      return out || 'Success (no output)';
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  /** 相对远程路径依据真实 Shell 目录解析。 */
  private async resolveRemotePath(connection: SSHConnection, remotePath: string, timeout: number): Promise<string> {
    if (path.posix.isAbsolute(remotePath)) return remotePath;
    const result = await SSHClient.executeCommand(connection, 'command pwd -P', undefined, timeout, true);
    const directory = result.stdout.replace(/\n$/, '');
    if (result.code !== 0 || result.stdoutTruncated || !path.posix.isAbsolute(directory)) throw new Error('Cannot resolve current shell directory for transfer.');
    return path.posix.resolve(directory, remotePath);
  }

  private validateDeletePath(srv: ServerConfig, requestedPath: string) {
    const trimmed = requestedPath.trim();
    if (!trimmed) throw new Error(`RM_SAFE: Empty paths are denied.`);
    if (!path.posix.isAbsolute(trimmed)) throw new Error(`RM_SAFE: Only absolute paths are allowed.`);
    const normalized = path.posix.resolve('/', trimmed);
    const restricted = ['/', '/etc', '/usr', '/bin', '/sbin', '/var', '/root', '/home', '/boot', '/dev', '/proc', '/sys'];
    if (restricted.includes(normalized)) {
      throw new Error(`RM_SAFE: Denied for restricted path '${normalized}'.`);
    }
    const roots = this.getAllowedRemoteRoots(srv);
    const allowed = roots.some((root) => normalized === root || normalized.startsWith(`${root}/`));
    if (!allowed) throw new Error(`RM_SAFE: Path is outside allowedRemoteRoots.`);
  }

  private getAllowedRemoteRoots(srv: ServerConfig): string[] {
    const roots = (srv.allowedRemoteRoots || []).map((root) => path.posix.resolve('/', root));
    if (roots.length === 0) throw new Error(`RM_SAFE: Configure allowedRemoteRoots before enabling deletion.`);
    const forbiddenRoots = ['/', '/etc', '/usr', '/bin', '/sbin', '/var', '/root', '/home', '/boot', '/dev', '/proc', '/sys'];
    if (roots.some((root) => forbiddenRoots.includes(root))) {
      throw new Error(`RM_SAFE: allowedRemoteRoots contains a restricted system root.`);
    }
    return roots;
  }

  private buildSafeRemoveCommand(srv: ServerConfig, requestedPath: string, recursive: boolean): string {
    if (srv.dangerMode === true) {
      return `rm ${recursive ? '-rf' : '-f'} -- ${this.shellEscape(requestedPath)}`;
    }
    const roots = this.getAllowedRemoteRoots(srv);
    const allowedPatterns = roots.map((root) => `${this.shellEscape(root)}|${this.shellEscape(root)}/*`).join('|');
    return `target=$(realpath -m -- ${this.shellEscape(requestedPath)}) && case "$target" in ${allowedPatterns}) rm ${recursive ? '-rf' : '-f'} -- "$target" ;; *) echo 'RM_SAFE: resolved path denied' >&2; (exit 64) ;; esac`;
  }

  private resolveAllowedLocalPath(requestedPath: string, mustExist: boolean): string {
    const roots = this.configManager.getAllowedLocalRoots();
    if (roots.length === 0) throw new Error(`Local file access is disabled. Configure allowedLocalRoots first.`);

    const resolved = path.resolve(requestedPath);
    const target = mustExist
      ? fs.realpathSync(resolved)
      : path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
    if (!mustExist && fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
      throw new Error(`Refusing to download through a symbolic link.`);
    }
    const allowed = roots.some((root) => {
      const realRoot = fs.realpathSync(root);
      const relative = path.relative(realRoot, target);
      return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    });
    if (!allowed) throw new Error(`Local path is outside allowedLocalRoots.`);
    return target;
  }
}
