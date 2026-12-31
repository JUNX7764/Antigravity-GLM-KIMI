import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { kimiBin, sameDir, isValidSessionId } from './kimi-lib.mjs';
import { fencedCommand, signalLinuxSession } from './write-fence.mjs';
import { gitEnv, branch } from './tower-workspace.mjs';

export class Kap {
  constructor(run, cwd, onEvent) {
    this.run = run;
    this.cwd = cwd;
    this.onEvent = onEvent;
    this.pending = new Map();
  }
  async start(profile) {
    const tower = this.run.execution === 'tower';
    const env = tower ? gitEnv() : { ...process.env };
    env.KIMI_CODE_SWARM = '0';
    env.KIMI_CODE_EXPERIMENTAL_TOWER = tower ? '1' : '0';
    env.KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY = String(this.run.concurrency);
    const args = ['web', '--json', '--host', '127.0.0.1', '--port', '0'];
    const command = this.commandLine = fencedCommand(kimiBin(), args, env, this.cwd, tower ? this.run : null, profile);
    // Keep the bwrap monitor alive until the service exits, even when the
    // collaboration runner receives a group-wide stop during receipt draining.
    const p = this.child = spawn(command.bin, command.args,
      { env: command.env, cwd: this.cwd, stdio: ['ignore', 'pipe', 'ignore'], detached: process.platform === 'linux' });
    if (p.pid) {
      try { command.mark(p.pid, message => { this.fault = message; }); } catch { /* 服务关闭时会直接清理临时目录 */ }
    }
    this.closed = new Promise((resolve) => {
      p.once('close', resolve);
      p.once('error', resolve);
    });
    const info = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('KAP 启动超时')), 15000);
      let line = '';
      this.closed.then(() => {
        clearTimeout(timer);
        reject(Error('KAP 启动失败，请检查 CLI 版本与运行环境'));
      });
      p.stdout.on('data', (chunk) => {
        if (line === null) return;
        line += chunk;
        if (!line.includes('\n') && line.length < 16384) return;
        clearTimeout(timer);
        try {
          resolve(JSON.parse(line.split('\n')[0]));
        } catch {
          reject(Error('KAP 就绪信息异常'));
        }
        line = null;
      });
    });
    if (
      !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(info.origin) ||
      !info.token ||
      !String(info.kimi_agent_protocol_version).startsWith('1.')
    )
      throw Error('不兼容的 KAP 本地服务');
    this.origin = new URL(info.origin).origin;
    this.token = info.token;
    const meta = await this.call('meta');
    if (
      !['websocket', 'tasks', 'session_wait', 'prompt_submit_ack', 'interactions_list'].every(
        (k) => meta.capabilities?.[k],
      )
    )
      throw Error('当前 CLI 缺少协作接口，未提交任务');
  }
  async call(path, body, method = body ? 'POST' : 'GET') {
    const r = await fetch(this.origin + '/api/v1/' + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + this.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
    });
    const obj = await r.json();
    if (!r.ok || obj.code)
      throw Error(
        'KAP ' +
          (obj.code || r.status) +
          ' ' +
          String(obj.msg || '请求失败')
            .replaceAll(this.token, '***')
            .slice(0, 240),
      );
    return obj.data ?? obj;
  }
  session(tail = '', body, method) {
    return this.call('sessions/' + this.id + tail, body, method);
  }
  async open() {
    const run = this.run;
    const tower = run.execution === 'tower';
    const config = {
      model: run.model,
      permission_mode: run.effectivePermissionMode,
      ...(run.effort ? { thinking: run.effort } : {}),
    };
    const s = run.sessionId
      ? await this.call('sessions/' + run.sessionId)
      : await this.call('sessions', {
          workspace_root: this.cwd,
          title: run.projectName + ' · ' + run.execution,
          agent_config: config,
        });
    if (
      !isValidSessionId(s.id) ||
      !sameDir(s.cwd || s.workspace_root, this.cwd) ||
      (run.sessionId && s.id !== run.sessionId) ||
      s.activity !== 'idle' ||
      s.pending_interaction !== 'none'
    )
      throw Error('会话忙碌或不属于当前目录，拒绝接管');
    this.id = s.id;
    this.target = { ...config, ...(tower ? { tower_mode: true, tower_base: branch } : { swarm_mode: true }) };
    const { agent } = await this.session('/profile', { agent_config: this.target });
    this.armed = true;
    if (!this.matches(agent)) throw Error('运行模式、模型、权限或思考档位未生效');
    await this.connect();
  }
  matches(a) {
    const t = this.target;
    return (
      a.model === t.model &&
      a.permission_mode === t.permission_mode &&
      (!t.thinking || a.thinking === t.thinking) &&
      a.tower_mode === !!t.tower_mode &&
      a.swarm_mode === !!t.swarm_mode
    );
  }
  async connect() {
    const socket = (this.socket = new WebSocket(this.origin.replace(/^http/, 'ws') + '/api/v1/ws', [
      'kimi-code.bearer.' + this.token,
    ]));
    this.revision = 0;
    const signal = AbortSignal.timeout(6000);
    socket.addEventListener('message', (e) => {
      if (socket !== this.socket) return;
      try {
        const f = JSON.parse(e.data);
        if (f.type === 'response') {
          this.pending.get(f.request_id)?.(f);
        } else if (f.session_id === this.id) {
          if (f.type === 'agent' && f.agent_id === 'main') {
            if (f.profile_revision && f.profile_revision < this.revision) return;
            this.revision = f.profile_revision || 0;
            if (!this.matches(f)) this.fault = '会话实际配置已变化';
          }
          this.onEvent(f);
        }
      } catch {
        this.fault = '协作事件格式异常';
      }
    });
    socket.addEventListener('error', () => socket.close());
    await once(socket, 'open', { signal });
    await this.command('subscribe', {});
  }
  async reconnect(stopped, pause = sleep) {
    // Only restore the subscription. The original prompt may already be executing.
    for (const delay of [300, 600, 900]) {
      if (stopped()) throw Error('已请求停止协作');
      await pause(delay);
      if (stopped()) throw Error('已请求停止协作');
      try {
        await this.connect();
        return;
      } catch {
        this.socket?.close();
        this.socket = null;
      }
    }
    throw Error('实时连接中断，无法确认后台任务状态');
  }
  command(type, values) {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('未收到 KAP 命令回执')), 4500);
      this.pending.set(id, (f) => {
        clearTimeout(timer);
        if (f.code) reject(Error('KAP 操作失败 ' + f.code));
        else resolve(f);
      });
      this.socket.send(JSON.stringify({ type, request_id: id, session_id: this.id, ...values }));
    }).finally(() => this.pending.delete(id));
  }
  async submit(id, text, extra = {}) {
    const send = () => this.session('/prompts/' + id, { content: [{ type: 'text', text }], ...extra }, 'PUT');
    let response;
    try {
      response = await send();
    } catch (error) {
      if (!['TimeoutError', 'TypeError'].includes(error.name)) throw error;
      response = await send(); // same server, same id, same payload
    }
    if (!response.submitted || response.prompt_id !== id) throw Error('任务提交未确认');
  }
  async close(cancel = false) {
    try { await this.shutdown(cancel); }
    finally {
      await this.commandLine?.drainRefresh?.();
      this.commandLine?.cleanup();
      this.commandLine = null;
    }
  }
  async shutdown(cancel) {
    this.socket?.close();
    this.socket = null;
    const p = this.child;
    if (this.armed && this.run.execution === 'swarm') this.resetFailed = true;
    if (!p || p.exitCode !== null || p.signalCode) return;
    if (this.armed) {
      if (cancel) await this.session(':cancel', { include_background: true }).catch(() => {});
      if (this.run.execution === 'swarm') {
        const reset = await this.session('/profile', { agent_config: { swarm_mode: false } }).catch(() => null);
        this.resetFailed = reset?.agent?.swarm_mode !== false;
      }
    }
    const signal = name => {
      if (process.platform !== 'linux') return p.kill(name);
      if (signalLinuxSession(p.pid, name)) return true;
      // A startup failure can precede setsid(). The service uses --die-with-parent.
      return name === 'SIGKILL' && p.kill(name);
    };
    signal('SIGTERM');
    await Promise.race([this.closed, sleep(2200, undefined, { ref: false })]);
    if (p.exitCode === null && !p.signalCode) {
      signal('SIGTERM');
      await Promise.race([this.closed, sleep(750, undefined, { ref: false })]);
    }
    if (p.exitCode === null && !p.signalCode) signal('SIGKILL');
    await this.closed;
  }
}
