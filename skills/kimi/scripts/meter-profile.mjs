import { randomBytes } from 'node:crypto';
import { parseToml, parseKimiConfig } from './model-config.mjs';
import { stripBom } from './runtime.mjs';
import { modelRoute } from './sessions.mjs';
import { poolModels } from './collaboration.mjs';

function unsupported() {
  throw Error('当前模型线路或凭证配置不支持本机用量核对，无法可靠控制预算。');
}

function encode(v) {
  if (Array.isArray(v)) return '[' + v.map(encode).join(', ') + ']';
  if (v && typeof v === 'object')
    return '{ ' + Object.entries(v).map(([key, value]) => JSON.stringify(key) + ' = ' + encode(value)).join(', ') + ' }';
  if (typeof v === 'number' && !Number.isFinite(v)) unsupported();
  return JSON.stringify(v);
}

// Use the exact bytes that were checked against the binding. No shell
// overrides, redirects, credentials in URLs or extra model hosts.
function endpoint(def) {
  if (!['openai', 'kimi', 'openai_responses'].includes(def.type) || !def.base_url || def.registry) unsupported();
  let url;
  try { url = new URL(def.base_url); } catch { unsupported(); }
  if ((url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) ||
      url.username || url.password || url.search || url.hash) unsupported();
  const suffix = def.type === 'openai_responses' ? '/responses' : '/chat/completions';
  return { url: new URL(url.href.replace(/\/+$/, '') + suffix), suffix };
}

function credentials(def, environment) {
  if (def.oauth) {
    if (def.api_key || def.api_key_env || !def.oauth.storage || !def.oauth.key) unsupported();
    return { oauth: { storage: def.oauth.storage, key: def.oauth.key } };
  }
  if (def.api_key_env && (def.api_key || !environment[def.api_key_env])) unsupported();
  const apiKey = def.api_key || (def.api_key_env && environment[def.api_key_env]) ||
    def.env?.[def.type === 'kimi' ? 'KIMI_API_KEY' : 'OPENAI_API_KEY'];
  if (apiKey && (typeof apiKey !== 'string' || /[\r\n]/.test(apiKey))) unsupported();
  return { apiKey };
}

export function meterProfile(source, run, origin, environment = process.env) {
  const config = parseKimiConfig({ source });
  const main = config.models.find(m => m.alias === run.model);
  const pool = poolModels(config);
  if (!main || modelRoute(main) !== run.route || JSON.stringify(pool) !== run.pool)
    throw Error('派活前模型或子模型线路已变化，已停止。');
  const doc = parseToml(stripBom(source));
  const routes = new Map();
  const bypass = [environment.NO_PROXY, environment.no_proxy, '127.0.0.1,localhost'].filter(Boolean).join(',');
  const env = { NO_PROXY: bypass, no_proxy: bypass, KIMI_DISABLE_TELEMETRY: '1', KIMI_CODE_INFINITE_RETRY: '0' };
  if (environment.KIMI_MODEL_NAME || environment.KIMI_CODE_CUSTOM_HEADERS) unsupported();
  const providers = Object.create(null), models = Object.create(null);
  const allowed = new Set([main.alias, ...pool.map(m => m.alias)]);
  // A provider's CLI-side credential is a random task token supplied in the
  // environment. The original API key stays in the forwarding process. For
  // OAuth the CLI resolves its existing credential reference on each request.
  for (const alias of allowed) {
    const model = config.models.find(m => m.alias === alias);
    if (!model) unsupported();
    const name = model.provider;
    const def = doc.providers[name];
    if (!def) unsupported();
    if (!providers[name]) {
      const { url, suffix } = endpoint(def);
      const { apiKey, oauth } = credentials(def, environment);
      const prefix = '/' + randomBytes(24).toString('hex') + '/v1';
      const provider = providers[name] = {
        type: def.type, base_url: origin + prefix, model_source: 'static',
      };
      const headers = Object.create(null);
      for (const [key, value] of Object.entries(def.custom_headers || {})) {
        if (!/^[a-z0-9-]+$/i.test(key) || /^(?:authorization|connection|host|content-.+|proxy-.+|transfer-encoding|upgrade)$/i.test(key) ||
            typeof value !== 'string' || /[\r\n]/.test(value)) unsupported();
        headers[key.toLowerCase()] = value;
      }
      let token;
      if (oauth) {
        provider.oauth = oauth;
        provider.api_key = '';
      } else {
        provider.api_key_env = 'KIMI_COLLABORATOR_GATE_' + routes.size;
        token = env[provider.api_key_env] = randomBytes(24).toString('hex');
      }
      if (name === 'managed:kimi-code') {
        if (environment.KIMI_CODE_BASE_URL && environment.KIMI_CODE_BASE_URL !== def.base_url) unsupported();
        env.KIMI_CODE_BASE_URL = provider.base_url;
      }
      routes.set(prefix + suffix, { name, url, type: def.type, apiKey, oauth, token, headers, models: new Map() });
    }
    const route = [...routes.values()].find(r => r.name === name);
    if (!route.models.has(model.model)) route.models.set(model.model, alias);
    models[alias] = doc.models[alias];
  }
  doc.default_model = main.alias;
  doc.providers = providers;
  doc.models = models;
  doc.telemetry = false;
  doc.model_catalog = { refresh_on_start: false };
  delete doc.provider_registries;
  // Service credentials are unrelated to inference. Do not copy literal
  // secrets into the temporary profile or silently disable permission rules.
  for (const service of Object.values(doc.services || {})) {
    if (service.api_key && !service.oauth) unsupported();
    delete service.api_key;
  }
  const text = Object.entries(doc).map(([key, v]) => JSON.stringify(key) + ' = ' + encode(v)).join('\n') + '\n';
  if (JSON.stringify(parseToml(text)) !== JSON.stringify(doc)) unsupported();
  return { profile: { text, env }, routes };
}
