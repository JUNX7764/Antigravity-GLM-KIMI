import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { normalizeWorkspace } from "./runtime.mjs";

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

// Hooks and IDEs can export a different repository's index and worktree.
export function workspaceEnv() {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_SHALLOW_FILE'])
    delete env[key];
  return env;
}

export function gitCapture(cwd, args, timeoutMs = 15000) {
  // 输出会被解析或作为补丁交给面板。保留合法文件名，不靠事后删除 ANSI 字符修正路径。
  const res = spawnSync("git", [
    "--no-optional-locks", "-c", "core.quotepath=false", "-c", "color.status=never", "-c", "color.diff=never", ...args,
  ], { cwd, env: workspaceEnv(), encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  if (res.error || res.status !== 0) return null;
  return (res.stdout || "").replace(/\n$/, "");
}

/**
 * 工作区的 Git 快照：isRepo / branch / head / status(--short) / diffStat(--stat)。
 * status 与 diffStat 用 `-- .` 限定在工作区目录内：工作区是大仓库的子目录时，不把仓库其它部分的文件列进来。
 * diffStat 以 HEAD 为基准，已暂存与未暂存的改动都算在内；仓库还没有任何提交（没有 HEAD）时只统计已暂存改动。
 */
export function gitSnapshot(workspace, { withDiffStat = true } = {}) {
  const dir = normalizeWorkspace(workspace);
  const isRepo = gitCapture(dir, ["rev-parse", "--is-inside-work-tree"]) === "true";
  if (!isRepo) return { isRepo: false, branch: null, head: null, status: "", diffStat: "" };
  const head = gitCapture(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const status = gitCapture(dir, ["-c", "status.relativePaths=true", "status", "--short", "--no-branch", "--no-show-stash", "--untracked-files=all", "--", "."]);
  return {
    isRepo: true,
    branch: gitCapture(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
    head,
    status: status ?? "",
    ...(status === null ? { statusUnavailable: true } : {}),
    diffStat: withDiffStat ? gitCapture(dir, ["diff", "--relative", "--stat", ...(head ? ["HEAD"] : ["--cached"]), "--", "."]) || "" : "",
  };
}

// core.quotepath=false 仍会给含空格或控制字符的路径加引号并使用 C 风格转义。
function gitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const escapes = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };
  return raw.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, ch) =>
    ch.length === 3 ? String.fromCharCode(parseInt(ch, 8)) : escapes[ch] ?? ch);
}

/** 只对 R/C 状态拆分新旧路径，普通文件名也可能包含箭头。 */
export function parseGitStatus(statusText) {
  const out = [];
  for (const line of String(statusText || "").split("\n")) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const raw = line.slice(3);
    const renamed = /[RC]/.test(code) && /^("(?:\\.|[^"\\])*"|[^"]+?) -> (.+)$/.exec(raw);
    out.push(renamed ? { code, path: gitPath(renamed[2]), oldPath: gitPath(renamed[1]) } : { code, path: gitPath(raw) });
  }
  return out;
}

/** 记录基线里已处于改动状态文件的 mtime/size，便于事后识别“本来就脏、这次又被改过”的文件。 */
export function fingerprintDirtyFiles(workspace, statusText) {
  const dir = normalizeWorkspace(workspace);
  const map = {};
  for (const { path: filePath } of parseGitStatus(statusText)) {
    map[filePath] = fileFingerprint(dir, filePath);
  }
  return map;
}

/**
 * 计算本次派活改动的文件：状态行相对基线新增/变化的文件，加上基线已脏但指纹变化的文件。
 * 返回 [{ path, change: "added"|"modified"|"deleted"|"dirty-before"|"reverted" }]。
 */
export function diffChangedFiles(workspace, beforeStatus, afterStatus, fingerprint) {
  const dir = normalizeWorkspace(workspace);
  const before = new Map(parseGitStatus(beforeStatus).map((entry) => [entry.path, entry.code]));
  const after = new Map(parseGitStatus(afterStatus).map((entry) => [entry.path, entry.code]));
  const changed = [];
  for (const [filePath, code] of after) {
    if (!before.has(filePath)) {
      const kind = code.includes("D") ? "deleted" : code.includes("?") ? "added" : "modified";
      changed.push({ path: filePath, change: kind });
    } else if (before.get(filePath) !== code) {
      changed.push({ path: filePath, change: "modified" });
    } else if (fingerprint && fingerprint[filePath] && fingerprint[filePath] !== "missing" && fingerprint[filePath] !== fileFingerprint(dir, filePath)) {
      changed.push({ path: filePath, change: "dirty-before" });
    }
  }
  for (const filePath of before.keys()) {
    if (!after.has(filePath)) changed.push({ path: filePath, change: "reverted" });
  }
  return changed;
}

/**
 * 保留工作区状态，同时把任务期间 HEAD 的净改动合并进文件清单；
 * 当前工作区的未提交 diff 仍由快照字段表示。
 */
export function summarizeRunGit(workspace, baseline, after, fingerprint) {
  const statusBefore = baseline?.statusBefore ?? baseline?.status ?? "";
  const headBefore = baseline?.headBefore !== undefined ? baseline.headBefore : baseline?.head;
  if (baseline?.statusUnavailable || after.statusUnavailable)
    return { ...after, headBefore, statusBefore, statusUnavailable: true, changedFiles: [] };
  const changed = new Set(diffChangedFiles(workspace, statusBefore, after.status, fingerprint).map(({ path }) => path));
  const isCommit = (value) => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
  if (after.isRepo && isCommit(after.head) && after.head !== headBefore) {
    const dir = normalizeWorkspace(workspace);
    const args = headBefore === null
      ? ["ls-tree", "-r", "--name-only", "-z", after.head, "--", "."]
      : isCommit(headBefore)
        ? ["diff", "--relative", "--no-renames", "--name-only", "-z", headBefore, after.head, "--", "."]
        : null;
    // 老记录可能没有起始 HEAD；无法比较时保留原有的工作区统计。
    if (args) {
      const names = gitCapture(dir, args, 3000);
      if (names === null)
        return { ...after, headBefore, statusBefore, statusUnavailable: true, changedFiles: [] };
      for (const name of names.split("\0")) if (name) changed.add(name);
    }
  }
  return { ...after, headBefore, statusBefore, changedFiles: [...changed] };
}

function fileFingerprint(dir, filePath) {
  try {
    const stat = fs.statSync(path.join(dir, filePath));
    return [stat.mtimeMs, stat.ctimeMs, stat.size, stat.ino].join(":");
  } catch {
    return "missing";
  }
}

export function hashKey(text) {
  return createHash("sha1").update(String(text)).digest("hex").slice(0, 16);
}
