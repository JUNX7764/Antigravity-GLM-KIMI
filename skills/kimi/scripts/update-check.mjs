#!/usr/bin/env node
/**
 * kimi-collaborator 版本更新检查（零 npm 依赖，只用 Node 内置 fetch）。
 *
 *   checkForUpdate({ force })      返回结构化结果；任何网络或解析异常都不抛未捕获错误
 *   parseSemver / compareSemver / isVersionNewer   纯函数版本比较（v0.1.1 与 0.1.1 等价）
 *   readPluginManifest()           从当前脚本位置定位插件根目录读 plugin.json 的真实版本
 *
 * 数据源（releases 与 tags 都查，比较两者最高正式版）：
 *   1. GET {apiBase}/repos/{repo}/releases?per_page=10 —— 忽略 draft / prerelease，取最高正式版；
 *      assets 里同时有 .tar.gz 与同名 .sha256 时优先用这两个文件，否则用 tag 归档包。
 *   2. GET {apiBase}/repos/{repo}/tags?per_page=20 —— 取最高正式 vX.Y.Z tag，下载 tag 归档包，
 *      详情页指向 releases/tag/{tag}。
 *   Tag 严格更高时用 Tag（只推了 tag、没建 Release 的新版本不能漏），否则用 Release（保留说明与 sha256）；
 *   任一数据源请求失败时降级用另一个。
 *
 * 结果缓存 24 小时（状态目录 antigravity-kimi-update-cache.json）；force=true 跳过缓存强制刷新。
 * 网络请求超时 4000ms。
 *
 * 环境变量：
 *   KIMI_UPDATE_REPO           目标仓库，默认 JUNX7764/Antigravity-GLM-KIMI
 *   KIMI_UPDATE_API_BASE       默认 https://api.github.com
 *   KIMI_UPDATE_ARCHIVE_BASE   默认 https://github.com
 *   KIMI_UPDATE_CHECK          设为 0 时关闭自动检查（force=1 的手动检查不受影响）
 *
 * 直接执行：node update-check.mjs [--force]   向 stdout 输出 JSON
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isTable, paths, readJsonSafe, str } from "./kimi-lib.mjs";

export const DEFAULT_REPO = "JUNX7764/Antigravity-GLM-KIMI";
export const DEFAULT_API_BASE = "https://api.github.com";
export const DEFAULT_ARCHIVE_BASE = "https://github.com";
export const CACHE_FILE_NAME = "antigravity-kimi-update-cache.json";
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const REQUEST_TIMEOUT_MS = 4000;

// ---------------------------------------------------------------------------
// 配置与路径
// ---------------------------------------------------------------------------

function trimSlash(value) {
  return str(value).trim().replace(/\/+$/, "");
}

export function updateConfig(env = process.env) {
  return {
    repo: str(env.KIMI_UPDATE_REPO).trim() || DEFAULT_REPO,
    apiBase: trimSlash(env.KIMI_UPDATE_API_BASE) || DEFAULT_API_BASE,
    archiveBase: trimSlash(env.KIMI_UPDATE_ARCHIVE_BASE) || DEFAULT_ARCHIVE_BASE,
    // 只有显式写成 0 才关闭自动检查；其它取值（含空）都按开启处理
    autoCheck: str(env.KIMI_UPDATE_CHECK).trim() !== "0",
  };
}

/** 插件根目录：skills/kimi/scripts/update-check.mjs 往上三层，源码目录与已安装目录都能定位到。 */
export function pluginRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

/** 读取插件清单；文件缺失或不是合法 JSON 时返回 null。 */
export function readPluginManifest(root = pluginRoot()) {
  const raw = readJsonSafe(path.join(root, "plugin.json"));
  if (!isTable(raw)) return null;
  return { name: str(raw.name), version: str(raw.version).trim(), root };
}

export function updateCacheFile(stateHome = paths().stateHome) {
  return path.join(stateHome, CACHE_FILE_NAME);
}

// ---------------------------------------------------------------------------
// 版本比较（纯函数）
// ---------------------------------------------------------------------------

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?(?:\+[0-9A-Za-z.-]+)?$/;

/** 解析 v0.1.1 / 0.1.1 / 1.2.3-beta.1；不合法返回 null。 */
export function parseSemver(value) {
  const text = str(value).trim().replace(/^[vV]/, "");
  const match = SEMVER_RE.exec(text);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] || "";
  return { major, minor, patch, prerelease, version: `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ""}` };
}

/**
 * 比较两个版本：a<b 返回 -1，a>b 返回 1，相等返回 0；任一不合法返回 null。
 * 数字段逐位比较；数字段相同时正式版高于预发布版（1.0.0 > 1.0.0-beta），其余按字符串比较。
 */
export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return left.prerelease > right.prerelease ? 1 : -1;
}

/** candidate 是否严格高于 current；任一不合法一律返回 false。 */
export function isVersionNewer(candidate, current) {
  return compareSemver(candidate, current) === 1;
}

/** 是否为正式版（不含预发布后缀）。 */
export function isStableVersion(value) {
  const parsed = parseSemver(value);
  return Boolean(parsed && !parsed.prerelease);
}

// ---------------------------------------------------------------------------
// 数据源
// ---------------------------------------------------------------------------

function errorText(error) {
  const name = error?.name || "";
  if (name === "TimeoutError" || name === "AbortError") return "检查超时";
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message || "未知错误";
}

async function fetchJson(url, { fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS }) {
  if (typeof fetchImpl !== "function") throw new Error("当前运行环境不支持 fetch");
  const response = await fetchImpl(url, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "kimi-collaborator-update-check" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`GitHub 接口返回 HTTP ${response.status}`);
  return response.json();
}

function archiveUrl(cfg, tag) {
  return `${cfg.archiveBase}/${cfg.repo}/archive/refs/tags/${tag}.tar.gz`;
}

function releasePageUrl(cfg, tag) {
  return `${cfg.archiveBase}/${cfg.repo}/releases/tag/${tag}`;
}

/** 最高正式版 Release；没有候选时返回 null。 */
export function pickRelease(releases, cfg) {
  let best = null;
  for (const release of Array.isArray(releases) ? releases : []) {
    if (!isTable(release) || release.draft === true || release.prerelease === true) continue;
    const tag = str(release.tag_name).trim();
    const parsed = parseSemver(tag);
    if (!parsed || parsed.prerelease) continue;
    if (best && compareSemver(parsed.version, best.parsed.version) !== 1) continue;
    best = { parsed, tag, release };
  }
  if (!best) return null;

  const { parsed, tag, release } = best;
  let downloadUrl = archiveUrl(cfg, tag);
  let sha256Url = "";
  // 只有 .tar.gz 与同名 .sha256 同时存在才用 Release 资产（可校验）；否则退回 tag 归档包
  const assets = (Array.isArray(release.assets) ? release.assets : []).filter(isTable);
  const tar = assets.find((asset) => str(asset.name).toLowerCase().endsWith(".tar.gz"));
  if (tar) {
    const tarName = str(tar.name);
    const base = tarName.slice(0, -".tar.gz".length);
    const sum = assets.find((asset) => {
      const name = str(asset.name);
      return name === `${tarName}.sha256` || name === `${base}.sha256`;
    });
    if (sum) {
      downloadUrl = str(tar.browser_download_url).trim() || downloadUrl;
      sha256Url = str(sum.browser_download_url).trim();
    }
  }
  return {
    source: "release",
    version: parsed.version,
    tag,
    notes: str(release.body).trim(),
    releaseUrl: str(release.html_url).trim() || releasePageUrl(cfg, tag),
    downloadUrl,
    sha256Url,
  };
}

/** 最高正式 vX.Y.Z tag；没有候选时返回 null。 */
export function pickTag(tags, cfg, excludedTags = new Set()) {
  let best = null;
  for (const tag of Array.isArray(tags) ? tags : []) {
    const name = str(isTable(tag) ? tag.name : tag).trim();
    if (excludedTags.has(name)) continue;
    const parsed = parseSemver(name);
    if (!parsed || parsed.prerelease) continue;
    if (best && compareSemver(parsed.version, best.parsed.version) !== 1) continue;
    best = { parsed, tag: name };
  }
  if (!best) return null;
  return {
    source: "tag",
    version: best.parsed.version,
    tag: best.tag,
    notes: "",
    releaseUrl: releasePageUrl(cfg, best.tag),
    downloadUrl: archiveUrl(cfg, best.tag),
    sha256Url: "",
  };
}

/** 单个数据源请求：失败不抛，返回 { ok, data } / { ok: false, error } 供调用方降级。 */
async function tryFetchJson(url, options) {
  try {
    return { ok: true, data: await fetchJson(url, options) };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * 查最新正式版本：releases 与 tags 都查，比较两者最高正式版。
 *   - Tag 严格更高 → 用 Tag（只推了 tag、没建 Release 的新版本不能漏）
 *   - 否则用 Release（保留更新说明与 sha256 校验文件）
 *   - 任一数据源请求失败时降级用另一个；两个都失败才把错误抛给调用方。
 */
export async function resolveLatest(options = {}) {
  const cfg = options.config || updateConfig(options.env);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const requestOptions = { fetchImpl, timeoutMs };
  const [releases, tags] = await Promise.all([
    tryFetchJson(`${cfg.apiBase}/repos/${cfg.repo}/releases?per_page=10`, requestOptions),
    tryFetchJson(`${cfg.apiBase}/repos/${cfg.repo}/tags?per_page=20`, requestOptions),
  ]);
  if (!releases.ok && !tags.ok) throw releases.error;
  const fromRelease = releases.ok ? pickRelease(releases.data, cfg) : null;
  // GitHub 允许用 vX.Y.Z 发布预览版。已明确标为草稿或预发布的同名 tag 不再作为正式版兜底。
  const excludedTags = new Set();
  if (releases.ok && Array.isArray(releases.data)) {
    for (const release of releases.data) {
      if (release?.draft === true || release?.prerelease === true) excludedTags.add(str(release.tag_name).trim());
    }
  }
  const fromTag = tags.ok ? pickTag(tags.data, cfg, excludedTags) : null;
  if (fromRelease && fromTag) return isVersionNewer(fromTag.version, fromRelease.version) ? fromTag : fromRelease;
  return fromRelease || fromTag || null;
}

// ---------------------------------------------------------------------------
// 缓存
// ---------------------------------------------------------------------------

function readCache(file) {
  const raw = readJsonSafe(file);
  if (!isTable(raw)) return null;
  const checkedAt = Number(raw.checkedAt);
  if (!Number.isFinite(checkedAt) || checkedAt <= 0) return null;
  if (str(raw.error).trim()) return null;
  return { ...raw, checkedAt };
}

function writeCache(file, result) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, `${JSON.stringify(result, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // 缓存写不进去不影响本次检查结果
  }
}

export function clearUpdateCache(stateHome = paths().stateHome) {
  try {
    fs.rmSync(updateCacheFile(stateHome), { force: true });
  } catch {
    // 缓存清不掉不影响升级结果
  }
}

// ---------------------------------------------------------------------------
// 检查入口
// ---------------------------------------------------------------------------

function baseResult(currentVersion) {
  return {
    ok: true,
    currentVersion,
    latestVersion: "",
    tag: "",
    source: "",
    hasUpdate: false,
    notes: "",
    releaseUrl: "",
    downloadUrl: "",
    sha256Url: "",
    checkedAt: 0,
    fromCache: false,
    disabled: false,
    error: "",
  };
}

/**
 * 检查是否有新版本。
 *   force=false  自动检查：关闭开关（KIMI_UPDATE_CHECK=0）时直接返回 disabled，命中 24 小时缓存则直接复用
 *   force=true   手动检查：忽略开关与缓存，重新请求并刷新缓存
 * 任何失败都通过 error 字段返回，不抛异常。
 */
export async function checkForUpdate(options = {}) {
  const env = options.env || process.env;
  const cfg = updateConfig(env);
  const now = options.now ?? Date.now();
  const root = options.pluginRoot || pluginRoot();
  const currentVersion = readPluginManifest(root)?.version || "";
  const cacheFile = updateCacheFile(options.stateHome || paths().stateHome);
  const base = baseResult(currentVersion);

  if (!options.force && !cfg.autoCheck) return { ...base, disabled: true, checkedAt: now };

  if (!options.force) {
    const cached = readCache(cacheFile);
    // 插件自身版本变了（刚升级完）就丢掉旧缓存，避免拿旧结论当最新
    if (cached && str(cached.currentVersion).trim() === currentVersion && now - cached.checkedAt < CACHE_TTL_MS) {
      return { ...base, ...cached, currentVersion, fromCache: true, error: "" };
    }
  }

  try {
    const latest = await resolveLatest({ config: cfg, fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs });
    if (!latest) {
      const empty = { ...base, checkedAt: now };
      writeCache(cacheFile, empty);
      return empty;
    }
    const result = {
      ...base,
      latestVersion: latest.version,
      tag: latest.tag,
      source: latest.source,
      hasUpdate: isVersionNewer(latest.version, currentVersion),
      notes: latest.notes,
      releaseUrl: latest.releaseUrl,
      downloadUrl: latest.downloadUrl,
      sha256Url: latest.sha256Url,
      checkedAt: now,
    };
    writeCache(cacheFile, result);
    return result;
  } catch (error) {
    // 失败不写缓存：下次检查照常重试；后台调用方据此静默
    return { ...base, checkedAt: now, error: errorText(error) };
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {};
  for (const arg of argv) if (arg.startsWith("--")) options[arg.slice(2)] = true;
  return options;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const options = parseArgs(process.argv.slice(2));
  checkForUpdate({ force: Boolean(options.force) })
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((error) => {
      // checkForUpdate 自己不抛，这里只是兜底
      process.stdout.write(`${JSON.stringify({ ...baseResult(""), error: errorText(error) }, null, 2)}\n`);
      process.exitCode = 1;
    });
}
