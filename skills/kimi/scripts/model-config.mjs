import fs from "node:fs";
import { paths, isTable, str, toInt, stripBom, pick, toStringArray } from "./runtime.mjs";

// ---------------------------------------------------------------------------
// TOML 子集解析器
// 覆盖 config.toml 会用到的语法：普通/带引号/点分键、基本字符串与多行字符串、字面量字符串、
// 数组、内联表、[table] 与 [[array of table]]、整数/浮点/布尔/日期（日期按字符串保留）。
// ---------------------------------------------------------------------------

export class TomlError extends Error {
  constructor(message, line, column) {
    super(`TOML 解析失败（第 ${line} 行第 ${column} 列）：${message}`);
    this.name = "TomlError";
  }
}

const BARE_KEY_CHAR = /[A-Za-z0-9_-]/;
const LOCAL_BASE_URL = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]+@)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

/** 无原型对象：既避免键名撞上原型成员，也让 "__proto__" 之类的键无法污染原型。 */
function newTable() {
  return { __proto__: null };
}

export function parseToml(text) {
  return new TomlParser(String(text)).parseDocument();
}

class TomlParser {
  constructor(src) {
    this.src = src;
    this.pos = 0;
    this.len = src.length;
    this.root = newTable();
    this.current = this.root;
  }

  fail(message) {
    let line = 1;
    let lineStart = 0;
    for (let i = 0; i < this.pos && i < this.len; i += 1) {
      if (this.src.charCodeAt(i) === 10) {
        line += 1;
        lineStart = i + 1;
      }
    }
    throw new TomlError(message, line, this.pos - lineStart + 1);
  }

  eof() {
    return this.pos >= this.len;
  }

  at(token) {
    return this.src.startsWith(token, this.pos);
  }

  skipSpaces() {
    while (!this.eof() && (this.src[this.pos] === " " || this.src[this.pos] === "\t")) this.pos += 1;
  }

  skipComment() {
    if (!this.eof() && this.src[this.pos] === "#") {
      while (!this.eof() && this.src[this.pos] !== "\n") this.pos += 1;
    }
  }

  /** 跳过空格、制表、换行与注释。 */
  skipBlank() {
    for (;;) {
      this.skipSpaces();
      if (!this.eof() && (this.src[this.pos] === "\n" || this.src[this.pos] === "\r")) {
        this.pos += 1;
        continue;
      }
      if (!this.eof() && this.src[this.pos] === "#") {
        this.skipComment();
        continue;
      }
      return;
    }
  }

  parseDocument() {
    this.skipBlank();
    while (!this.eof()) {
      if (this.src[this.pos] === "[") this.parseTableHeader();
      else this.parseAssignment(this.current);
      this.skipSpaces();
      this.skipComment();
      if (this.eof()) return this.root;
      if (this.src[this.pos] !== "\n" && this.src[this.pos] !== "\r") this.fail("键值对之后出现多余内容");
      this.skipBlank();
    }
    return this.root;
  }

  parseTableHeader() {
    const isArray = this.at("[[");
    this.pos += isArray ? 2 : 1;
    const parts = this.parseKey();
    this.skipSpaces();
    if (!this.at(isArray ? "]]" : "]")) this.fail("表头缺少右括号");
    this.pos += isArray ? 2 : 1;
    this.current = this.descend(parts, isArray);
    if (this.current === this.root.thinking) this.thinkingHeader = this.pos;
  }

  parseAssignment(table) {
    const parts = this.parseKey();
    this.skipSpaces();
    if (this.eof() || this.src[this.pos] !== "=") this.fail("键名之后缺少 =");
    this.pos += 1;
    this.skipSpaces();
    const start = this.pos;
    const value = this.parseValue();
    const owner = this.descendForAssignment(table, parts);
    const key = parts.at(-1);
    this.onValue?.(owner, key, start, this.pos);
    owner[key] = value;
  }

  parseKey() {
    const parts = [];
    for (;;) {
      this.skipSpaces();
      const c = this.src[this.pos];
      if (c === '"') parts.push(this.at('"""') ? this.parseMultilineBasicString() : this.parseBasicString());
      else if (c === "'") parts.push(this.at("'''") ? this.parseMultilineLiteralString() : this.parseLiteralString());
      else {
        const start = this.pos;
        while (!this.eof() && BARE_KEY_CHAR.test(this.src[this.pos])) this.pos += 1;
        if (this.pos === start) this.fail("期望键名");
        parts.push(this.src.slice(start, this.pos));
      }
      this.skipSpaces();
      if (this.src[this.pos] === ".") {
        this.pos += 1;
        continue;
      }
      return parts;
    }
  }

  parseValue() {
    if (this.eof()) this.fail("期望一个值");
    const c = this.src[this.pos];
    if (c === '"') return this.at('"""') ? this.parseMultilineBasicString() : this.parseBasicString();
    if (c === "'") return this.at("'''") ? this.parseMultilineLiteralString() : this.parseLiteralString();
    if (c === "[") return this.parseArray();
    if (c === "{") return this.parseInlineTable();
    return this.parseBareValue();
  }

  parseBareValue() {
    const start = this.pos;
    while (!this.eof()) {
      const c = this.src[this.pos];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "#" || c === "]" || c === "}") break;
      this.pos += 1;
    }
    if (this.pos === start) this.fail("期望一个值");
    const token = this.src.slice(start, this.pos);
    if (token === "true") return true;
    if (token === "false") return false;
    if (/^[+-]?(inf|nan)$/i.test(token)) {
      return token.toLowerCase().endsWith("nan") ? NaN : token.startsWith("-") ? -Infinity : Infinity;
    }
    // 日期时间按原样字符串保留，避免被当成减法表达式
    if (/^\d{4}-\d{2}-\d{2}/.test(token) || /^\d{2}:\d{2}/.test(token)) return token;
    const compact = token.replace(/_/g, "");
    const sign = compact.startsWith("-") ? -1 : 1;
    const body = compact.replace(/^[+-]/, "");
    if (/^0x[0-9a-f]+$/i.test(body)) return sign * Number.parseInt(body.slice(2), 16);
    if (/^0o[0-7]+$/.test(body)) return sign * Number.parseInt(body.slice(2), 8);
    if (/^0b[01]+$/.test(body)) return sign * Number.parseInt(body.slice(2), 2);
    if (/^\d+$/.test(body)) {
      const n = sign * Number(body);
      return Number.isSafeInteger(n) ? n : token;
    }
    if (/^(?:\d+\.\d+(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+|\.\d+(?:[eE][+-]?\d+)?)$/.test(body)) return sign * Number(body);
    return token;
  }

  parseArray() {
    this.pos += 1;
    const out = [];
    for (;;) {
      this.skipBlank();
      if (this.eof()) this.fail("数组缺少 ]");
      if (this.src[this.pos] === "]") {
        this.pos += 1;
        return out;
      }
      out.push(this.parseValue());
      this.skipBlank();
      if (this.src[this.pos] === ",") {
        this.pos += 1;
        continue;
      }
      if (this.src[this.pos] === "]") {
        this.pos += 1;
        return out;
      }
      this.fail("数组元素之间缺少逗号");
    }
  }

  parseInlineTable() {
    this.pos += 1;
    const table = newTable();
    this.skipSpaces();
    if (this.src[this.pos] === "}") {
      this.pos += 1;
      return table;
    }
    for (;;) {
      const parts = this.parseKey();
      this.skipSpaces();
      if (this.src[this.pos] !== "=") this.fail("内联表缺少 =");
      this.pos += 1;
      this.skipSpaces();
      const start = this.pos;
      const value = this.parseValue();
      const owner = this.descendForAssignment(table, parts);
      this.onValue?.(owner, parts.at(-1), start, this.pos);
      owner[parts[parts.length - 1]] = value;
      this.skipSpaces();
      if (this.src[this.pos] === ",") {
        this.pos += 1;
        this.skipSpaces();
        continue;
      }
      if (this.src[this.pos] === "}") {
        this.pos += 1;
        return table;
      }
      this.fail("内联表缺少 }");
    }
  }

  descendForAssignment(table, parts) {
    let node = table;
    for (const key of parts.slice(0, -1)) {
      if (!Object.hasOwn(node, key)) node[key] = newTable();
      node = Array.isArray(node[key]) ? node[key][node[key].length - 1] : node[key];
      if (!isTable(node)) this.fail(`键 "${key}" 已是非表值，无法继续展开`);
    }
    return node;
  }

  descend(parts, isArray) {
    let node = this.root;
    for (let i = 0; i < parts.length; i += 1) {
      const key = parts[i];
      const last = i === parts.length - 1;
      if (!Object.hasOwn(node, key)) node[key] = last && isArray ? [] : newTable();
      let target = node[key];
      if (Array.isArray(target)) target = target[target.length - 1];
      if (last) {
        if (isArray) {
          const arr = node[key];
          if (!Array.isArray(arr)) this.fail(`"${key}" 已定义为非数组，不能再用 [[…]] 追加`);
          const element = newTable();
          arr.push(element);
          return element;
        }
        if (!isTable(target)) this.fail(`"${key}" 已定义为非表值`);
        return target;
      }
      if (!isTable(target)) this.fail(`键 "${key}" 已是非表值，无法继续展开`);
      node = target;
    }
    return node;
  }

  parseEscape() {
    this.pos += 1;
    if (this.eof()) this.fail("转义序列不完整");
    const c = this.src[this.pos];
    this.pos += 1;
    switch (c) {
      case "b":
        return "\b";
      case "t":
        return "\t";
      case "n":
        return "\n";
      case "f":
        return "\f";
      case "r":
        return "\r";
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "u":
      case "U": {
        const width = c === "u" ? 4 : 8;
        const hex = this.src.slice(this.pos, this.pos + width);
        if (hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) this.fail("Unicode 转义不合法");
        this.pos += width;
        const code = Number.parseInt(hex, 16);
        if (code > 0x10ffff) this.fail("Unicode 转义超出范围");
        return String.fromCodePoint(code);
      }
      default:
        this.fail(`未知转义序列 \\${c}`);
    }
  }

  parseBasicString() {
    this.pos += 1;
    let out = "";
    for (;;) {
      if (this.eof()) this.fail("字符串缺少右引号");
      const c = this.src[this.pos];
      if (c === '"') {
        this.pos += 1;
        return out;
      }
      if (c === "\\") {
        out += this.parseEscape();
        continue;
      }
      if (c === "\n") this.fail("单行字符串不能换行");
      out += c;
      this.pos += 1;
    }
  }

  parseLiteralString() {
    this.pos += 1;
    const end = this.src.indexOf("'", this.pos);
    if (end === -1) this.fail("字面量字符串缺少右引号");
    const out = this.src.slice(this.pos, end);
    if (out.includes("\n")) this.fail("单行字符串不能换行");
    this.pos = end + 1;
    return out;
  }

  trimFirstNewline() {
    if (this.at("\r\n")) this.pos += 2;
    else if (this.at("\n")) this.pos += 1;
  }

  parseMultilineBasicString() {
    this.pos += 3;
    this.trimFirstNewline();
    let out = "";
    for (;;) {
      if (this.eof()) this.fail('多行字符串缺少结束符 """');
      if (this.src[this.pos] === '"') {
        let quotes = 0;
        while (this.src[this.pos + quotes] === '"') quotes += 1;
        if (quotes >= 3) {
          out += '"'.repeat(quotes - 3);
          this.pos += quotes;
          return out;
        }
        out += '"'.repeat(quotes);
        this.pos += quotes;
        continue;
      }
      if (this.src[this.pos] === "\\") {
        // 行尾反斜杠：续行，吞掉其后所有空白与换行
        let look = this.pos + 1;
        while (this.src[look] === " " || this.src[look] === "\t") look += 1;
        if (this.src[look] === "\n" || this.src[look] === "\r") {
          // 只吞掉反斜杠之后的空白与换行；反斜杠之前的空白按规范保留
          this.pos = look;
          while (!this.eof() && /\s/.test(this.src[this.pos])) this.pos += 1;
          continue;
        }
        out += this.parseEscape();
        continue;
      }
      out += this.src[this.pos];
      this.pos += 1;
    }
  }

  parseMultilineLiteralString() {
    this.pos += 3;
    this.trimFirstNewline();
    let out = "";
    for (;;) {
      const end = this.src.indexOf("'", this.pos);
      if (end === -1) this.fail("多行字面量字符串缺少结束符 '''");
      out += this.src.slice(this.pos, end);
      let run = 0;
      while (this.src[end + run] === "'") run += 1;
      this.pos = end + run;
      // 连续 3 个及以上引号时，最后 3 个是结束符，其余属于内容
      if (run >= 3) return out + "'".repeat(run - 3);
      out += "'".repeat(run);
    }
  }
}

// ---------------------------------------------------------------------------
// config.toml
// ---------------------------------------------------------------------------

/**
 * 解析 Kimi 配置，返回：
 *   { configPath, defaultModel, defaultPermissionMode, thinking, thinkingEffort, models, providers,
 *     modelCount, localCount, cloudCount, warnings }
 * 每个 model：{ alias, displayName, provider, providerType, baseUrl, model, maxContextSize,
 *               supportEfforts, defaultEffort, capabilities, isLocal, kind: "cloud"|"local" }
 * thinking：config.toml 里 [thinking] 段的只读快照 { enabled, effort }（缺段时为 null）；
 * thinkingEffort：全局当前思考档位（未配置时为 null）。
 */
export function parseKimiConfig(opts = {}) {
  const configPath = opts.configPath || paths().config;
  let source;
  try {
    source = opts.source ?? fs.readFileSync(configPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") error.message = `找不到 Kimi 配置文件：${configPath}`;
    if (["EACCES", "EPERM"].includes(error.code)) error.message = `无权读取 Kimi 配置（${error.code}），请检查文件权限或宿主沙箱授权。`;
    throw error;
  }
  const toml = parseToml(stripBom(source));

  const providers = newTable();
  for (const [name, def] of Object.entries(isTable(toml.providers) ? toml.providers : {})) {
    if (!isTable(def)) continue;
    const baseUrl = str(pick(def, "base_url", "baseUrl"));
    providers[name] = { name, type: str(pick(def, "type")), baseUrl, isLocal: LOCAL_BASE_URL.test(baseUrl) };
  }

  const models = [];
  const warnings = [];
  for (const [alias, def] of Object.entries(isTable(toml.models) ? toml.models : {})) {
    if (!isTable(def)) continue;
    const slash = alias.indexOf("/");
    const provider = str(pick(def, "provider")) || (slash > -1 ? alias.slice(0, slash) : alias);
    const providerDef = providers[provider];
    const baseUrl = providerDef ? providerDef.baseUrl : "";
    const modelId = str(pick(def, "model")) || (slash > -1 ? alias.slice(slash + 1) : alias);
    const isLocal = LOCAL_BASE_URL.test(baseUrl);
    if (!providerDef) warnings.push(`模型 ${alias} 引用了未定义的 provider「${provider}」`);
    models.push({
      alias,
      displayName: str(pick(def, "display_name", "displayName")) || modelId,
      provider,
      providerType: providerDef ? providerDef.type : "",
      baseUrl,
      model: modelId,
      maxContextSize: toInt(pick(def, "max_context_size", "maxContextSize")),
      supportEfforts: toStringArray(pick(def, "support_efforts", "supportEfforts")),
      defaultEffort: str(pick(def, "default_effort", "defaultEffort")) || null,
      capabilities: toStringArray(def.capabilities),
      isLocal,
      kind: isLocal ? "local" : "cloud",
    });
  }

  const defaultModel = str(pick(toml, "default_model", "defaultModel")) || null;
  const defaultPermissionMode = str(pick(toml, "default_permission_mode", "defaultPermissionMode")) || null;
  if (defaultModel && !models.some((m) => m.alias === defaultModel)) {
    warnings.push(`default_model「${defaultModel}」不在 [models.*] 中`);
  }

  // 控制台与派活脚本只读 [thinking]，用来判断能否为任务单独指定档位。
  const thinkingTable = isTable(toml.thinking) ? toml.thinking : null;
  const thinking = thinkingTable
    ? { enabled: thinkingTable.enabled === true ? true : thinkingTable.enabled === false ? false : null, effort: str(pick(thinkingTable, "effort")) || null }
    : null;

  const localCount = models.filter((m) => m.isLocal).length;
  return {
    configPath,
    defaultModel,
    defaultPermissionMode,
    thinking,
    secondaryModel: isTable(toml.secondary_model) ? toml.secondary_model : null,
    thinkingEffort: thinking?.effort || null,
    models,
    providers,
    modelCount: models.length,
    localCount,
    cloudCount: models.length - localCount,
    warnings,
  };
}

export function findModel(config, alias) {
  const wanted = str(alias).trim();
  if (!wanted) return null;
  return config.models.find((m) => m.alias === wanted) || config.models.find((m) => m.alias.toLowerCase() === wanted.toLowerCase()) || null;
}

/** 输入写错时的相近模型提示：按 provider 名与模型名片段（长度 ≥ 2）做包含匹配。 */
export function suggestModels(config, input) {
  const parts = str(input).toLowerCase().split(/[\s/]+/).filter((part) => part.length >= 2);
  if (!parts.length) return [];
  return config.models
    .filter((m) => parts.some((part) => m.alias.toLowerCase().includes(part)))
    .slice(0, 6)
    .map((m) => m.alias);
}

// ---------------------------------------------------------------------------
// 思考档位（[thinking].effort）
// ---------------------------------------------------------------------------

/** 档位取值只允许字母数字与 . _ -，避免传入引号、换行等无效值。 */
const EFFORT_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 规范化档位取值：非法（空、含特殊字符）一律返回空串。 */
export function normalizeEffort(value) {
  const text = str(value).trim();
  return EFFORT_VALUE_RE.test(text) ? text : "";
}

/** 在已知模型时校验档位是否可用；模型未知（无 config）时只做格式校验。 */
export function resolveEffort(value, model) {
  const effort = normalizeEffort(value);
  if (!effort) return null;
  if (!model) return effort;
  const supported = Array.isArray(model.supportEfforts) ? model.supportEfforts.map((item) => str(item).trim()).filter(Boolean) : [];
  return supported.includes(effort) ? effort : null;
}

// 仅生成子进程的私有副本。按解析器定位真值，保留注释、多行字符串及其它模型的配置。
export function taskConfigText(source, alias, effort) {
  if (!normalizeEffort(effort) || ["off", "default"].includes(effort)) throw new Error("无效的思考档位");
  const text = stripBom(source);
  const parser = new TomlParser(text);
  const spans = new Map();
  parser.onValue = (owner, key, start, end) => {
    if (!["effort", "thinking", "default_effort"].includes(key)) return;
    if (!spans.has(owner)) spans.set(owner, new Map());
    spans.get(owner).set(key, [start, end]);
  };
  const doc = parser.parseDocument();
  const model = doc.models?.[alias];
  if (!model || !toStringArray(pick(model, "support_efforts", "supportEfforts")).includes(effort)) throw new Error("模型档位已变更，请刷新后重试");
  if (doc.thinking?.enabled === false || doc.thinking?.effort === "off") throw new Error("配置已关闭思考");
  const edits = [];
  const value = JSON.stringify(effort);
  const entry = spans.get(doc.thinking)?.get("effort");
  const inline = spans.get(doc)?.get("thinking");
  if (entry) edits.push([...entry, value]);
  else if (parser.thinkingHeader) {
    const at = text.indexOf("\n", parser.thinkingHeader);
    const pos = at === -1 ? text.length : at + 1;
    edits.push([pos, pos, (at === -1 ? "\n" : "") + "effort = " + value + "\n"]);
  } else if (inline && text[inline[0]] === "{") {
    const pos = inline[0] + 1;
    edits.push([pos, pos, " effort = " + value + (Object.keys(doc.thinking).length ? "," : " ")]);
  } else if (!doc.thinking || isTable(doc.thinking)) edits.push([0, 0, "thinking.effort = " + value + "\n"]);
  else throw new Error("无法生成独立思考配置");
  const modelDefault = spans.get(model)?.get("default_effort");
  if (modelDefault) edits.push([...modelDefault, value]);
  let copy = text;
  for (const [start, end, replacement] of edits.sort((a, b) => b[0] - a[0])) copy = copy.slice(0, start) + replacement + copy.slice(end);
  if (parseToml(copy).thinking?.effort !== effort) throw new Error("独立思考配置校验失败");
  return copy;
}

/** 只读读取 config.toml 当前的全局思考档位（文件缺失或语法错误时返回 null）。 */
export function readConfigThinkingEffort(configPath = paths().config) {
  try {
    const toml = parseToml(stripBom(fs.readFileSync(configPath, "utf8")));
    return isTable(toml.thinking) ? str(pick(toml.thinking, "effort")) || null : null;
  } catch {
    return null;
  }
}
