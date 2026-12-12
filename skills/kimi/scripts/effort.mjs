// Task-specific thinking settings. A session's own profile can override config.toml.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  paths,
  kimiBin,
  isPidAlive,
  taskConfigText,
  effortIsolationReason,
  readSessionThinkingEffort,
  updateStatus,
  readJsonSafe,
  kimiBinSignature,
  isValidSessionId,
} from './kimi-lib.mjs';

const liveProbes = new Map();

// Only a synthetic profile and a single loopback endpoint. No user home, hooks, prompts,
// credentials or project files enter this check. Absence of a signal never means success.
async function probeOpenAI(bin, flag) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-effort-probe-'));
  const server = http.createServer();
  let reported = null;
  try {
    server.on('request', async (req, res) => {
      try {
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
          res.writeHead(404).end();
          return;
        }
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 1024 * 1024) {
            res.writeHead(413).end();
            return;
          }
        }
        const payload = JSON.parse(body);
        if (payload.model === 'o3-mini') reported = payload.reasoning_effort ?? payload.reasoning?.effort;
        // Only a successful first override needs a synthetic answer for the resume test.
        if (reported === 'low') {
          res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
          const chunk = (delta, finish_reason) =>
            JSON.stringify({
              id: 'chatcmpl-check',
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: payload.model,
              choices: [{ index: 0, delta, finish_reason }],
            });
          res.write('data: ' + chunk({ role: 'assistant', content: 'ok' }, null) + '\n\n');
          res.end('data: ' + chunk({}, 'stop') + '\n\ndata: [DONE]\n\n');
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: { message: 'End of local capability check' } }));
      } catch {
        res.destroy();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const home = path.join(base, 'data');
    fs.mkdirSync(home);
    fs.writeFileSync(
      path.join(home, 'config.toml'),
      `default_model = "test/model"
[model_catalog]
refresh_on_start = false
[thinking]
enabled = true
effort = "high"
[providers.test]
type = "openai"
base_url = "http://127.0.0.1:${server.address().port}/v1"
api_key = "unused"
model_source = "static"
[models."test/model"]
provider = "test"
model = "o3-mini"
max_context_size = 100000
capabilities = ["thinking"]
support_efforts = ["low","medium","high"]
default_effort = "high"
`,
      { mode: 0o600 }
    );
    const env = {
      HOME: base,
      KIMI_CODE_HOME: home,
      TMPDIR: base,
      PATH: process.env.PATH,
      GIT_CEILING_DIRECTORIES: base,
      NO_PROXY: '127.0.0.1',
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
    };
    async function check(level, id) {
      reported = null;
      const args = flag ? [flag, level] : [];
      if (!flag) env.KIMI_MODEL_THINKING_EFFORT = level;
      if (id) args.push('-S', id);
      args.push('-m', 'test/model', '-p', 'Local capability check', '--output-format', 'stream-json');
      const child = spawn(bin, args, {
        cwd: base,
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 6000,
        killSignal: 'SIGKILL',
      });
      let output = '';
      child.stdout.on('data', (chunk) => {
        output = (output + chunk).slice(-8192);
      });
      await once(child, 'close');
      for (const line of output.trim().split('\n').reverse()) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.type === 'session.resume_hint' && isValidSessionId(event.session_id)) return event.session_id;
      }
    }
    const id = await check('low');
    if (reported !== 'low') return reported === 'high' ? { fresh: false, resume: false } : null;
    // A CLI can apply the setting on creation but still prefer a saved session profile.
    if (id) await check('medium', id);
    return { fresh: true, resume: reported === 'medium' };
  } finally {
    server.close();
    server.closeAllConnections?.();
    trash(base);
  }
}

function trash(dir) {
  return spawnSync('trash', [dir], { stdio: 'ignore', timeout: 4000 }).status === 0;
}

// An updated CLI can support an explicit flag or start honoring the existing env variable.
// Cache measured results by executable, never by a fixed maximum supported version.
export async function detectEffortSupport(caps, models) {
  if (caps.openAIEffort || !caps.canProbeEffort || !models.some((m) => m.providerType === 'openai' && m.supportEfforts?.length))
    return caps;
  const key = caps.binSignature;
  if (!liveProbes.has(key)) {
    liveProbes.clear();
    liveProbes.set(
      key,
      probeOpenAI(kimiBin(), caps.effortFlag).catch(() => null)
    );
  }
  const supported = await liveProbes.get(key);
  if (supported === null || kimiBinSignature() !== key) return caps;
  const measured = { ...caps, openAIEffort: supported };
  try {
    updateStatus((status) => {
      if (kimiBinSignature() === key) status.cliCapabilities = measured;
    });
  } catch {
    /* A read-only state directory must not prevent showing models. */
  }
  return measured;
}

export function effortMode(model, caps, resume = false) {
  if (model.providerType === 'openai' && caps.canProbeEffort) {
    const supported = resume ? caps.openAIEffort?.resume : caps.openAIEffort?.fresh;
    if (!supported) return 'config';
    return caps.effortFlag ? 'flag' : 'env';
  }
  if (caps.effortFlag) return 'flag';
  if (model.providerType === 'kimi') return 'env';
  return 'config';
}

export function planEffort({ config, model, caps, effort, sessionId, sessionDir }) {
  if (!effort) return { mode: 'default' };
  const mode = effortMode(model, caps, !!sessionId);
  const reason = effortIsolationReason({ config, version: caps.kimiVersion, effortFlag: caps.effortFlag });
  if (reason) return { reason };
  if (!sessionId) return { mode };
  const saved = readSessionThinkingEffort(sessionDir);
  if (saved === 'off') return { reason: '历史会话已关闭思考', sessionConflict: true };
  if (mode === 'config') {
    if (saved === effort) return { mode: 'session' };
    return {
      reason: saved ? `该会话固定使用 ${saved}，续聊时无法切换到 ${effort}` : '无法确认历史会话的思考档位',
      sessionConflict: true,
    };
  }
  return { mode, warning: !saved ? '未找到历史思考设置，若原会话已关闭思考，本次档位可能不生效。' : null };
}

const taskPrefix = '.antigravity-effort-';
const ownerFile = '.task-owner.json';

// A task home is private. Never follow a replaced config link, edit the user's config,
// or move the original sessions and locks. Scrub the task copy before trashing it.
function cleanTask(dir, identity) {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    const file = path.join(dir, 'config.toml');
    if (fs.existsSync(file)) {
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const info = fs.fstatSync(fd);
        if (!info.isFile() || info.nlink !== 1 || identity !== `${info.dev}:${info.ino}`) return false;
        fs.ftruncateSync(fd, 0);
      } finally {
        fs.closeSync(fd);
      }
    }
    return trash(dir);
  } catch {
    return false;
  }
}

// A detached child can outlive the supervisor. Reclaim its private directory only
// once both processes have exited. A missing or malformed owner record is left alone.
export function reapTaskHomes() {
  const { home } = paths();
  let entries;
  try {
    entries = fs.readdirSync(home, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(taskPrefix)) continue;
    const dir = path.join(home, entry.name);
    const owner = readJsonSafe(path.join(dir, ownerFile));
    if (
      !owner ||
      owner.name !== entry.name ||
      !owner.identity ||
      !Number.isInteger(owner.supervisor) ||
      owner.supervisor <= 0 ||
      (owner.child !== null && (!Number.isInteger(owner.child) || owner.child <= 0)) ||
      isPidAlive(owner.supervisor) ||
      (owner.child && isPidAlive(owner.child))
    )
      continue;
    cleanTask(dir, owner.identity);
  }
}

export function createTaskHome(config, model, effort) {
  const { home } = paths();
  const copy = taskConfigText(fs.readFileSync(config.configPath, 'utf8'), model.alias, effort);
  const dir = fs.mkdtempSync(path.join(home, taskPrefix));
  let identity;
  const mark = (child) =>
    fs.writeFileSync(
      path.join(dir, ownerFile),
      JSON.stringify({ name: path.basename(dir), supervisor: process.pid, child, identity }),
      { mode: 0o600 }
    );
  try {
    for (const name of ['sessions', 'locks', 'skills', 'agents', 'plugins', 'credentials', 'mcp.json', 'hooks']) {
      const source = path.join(home, name);
      if (name === 'sessions' || name === 'locks') fs.mkdirSync(source, { recursive: true, mode: 0o700 });
      if (fs.existsSync(source))
        fs.symlinkSync(source, path.join(dir, name), fs.statSync(source).isDirectory() ? 'dir' : 'file');
    }
    const fd = fs.openSync(path.join(dir, 'config.toml'), 'wx', 0o600);
    try {
      const info = fs.fstatSync(fd);
      identity = `${info.dev}:${info.ino}`;
      mark(null);
      fs.writeFileSync(fd, copy);
    } finally {
      fs.closeSync(fd);
    }
    return { dir, mark, cleanup: () => cleanTask(dir, identity) };
  } catch (error) {
    cleanTask(dir, identity);
    throw error;
  }
}
