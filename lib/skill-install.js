import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { getKey, getBaseUrl } from "./config.js";
import { extractZipSafely, validateSlug } from "./archive.js";
import { apiFetch } from "./api.js";
import { assertSecureDownloadUrl, downloadResponseToFile } from "./download.js";
import { displayClient, resolveSkillClient } from "./agent-target.js";
import {
  collectInstalledSkillStatuses,
  destinationClients,
  getSkillRecord,
  hashSkillDirectory,
  loadSkillState,
  readInstalledSkillMetadata,
  saveSkillState,
  setSkillRecord,
  skillDestination,
} from "./skill-state.js";

const CLI_SKILL_HEADERS = { "X-ManturHub-Client": "cli" };

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function fetchOnlineSkills() {
  const response = await apiFetch("/api/v1/skills", {
    auth: "optional",
    headers: CLI_SKILL_HEADERS,
  });
  if (!response.ok) throw new Error(`Skill 列表获取失败（HTTP ${response.status}）`);
  return (response.json.skills || response.json || []).filter((item) => item.kind !== "suite");
}

async function fetchSkillDetail(slug) {
  const response = await apiFetch(`/api/v1/skills/${encodeURIComponent(slug)}`, {
    auth: "optional",
    headers: CLI_SKILL_HEADERS,
  });
  if (response.status === 404) {
    throw new Error(`Skill 不存在: ${slug}（用 \`manturhub skill ls\` 看可用列表）`);
  }
  if (!response.ok) throw new Error(`Skill 信息获取失败（HTTP ${response.status}）`);
  const detail = response.json.skill || response.json;
  if (!detail?.version) {
    throw new Error(`线上 Skill「${slug}」缺少 version，平台需先修正后才能安装`);
  }
  return detail;
}

function detectExistingClient(slug) {
  const codex = existsSync(skillDestination(slug, "codex"));
  const claude = existsSync(skillDestination(slug, "claude-code"));
  if (codex && claude) return "all";
  if (codex) return "codex";
  if (claude) return "claude-code";
  return null;
}

async function resolveTargetClient(slug, client, action) {
  if (action === "update" && !client) {
    const existing = detectExistingClient(slug);
    if (existing) return { client: existing, detected: true };
  }
  return resolveSkillClient(client);
}

function assertSafeToReplace(destinations, slug, state, baseUrl, force) {
  if (force) return;
  for (const { client, path } of destinations) {
    if (!existsSync(path)) continue;
    const record = getSkillRecord(state, slug, client);
    if (!record || record.base_url !== baseUrl) {
      throw new Error(
        `本地 Skill「${slug}」尚未由当前环境记录版本，为防止覆盖用户修改，已停止。`
        + `\n确认覆盖请加 --force；本地目录: ${path}`
      );
    }
    let currentHash;
    try {
      currentHash = hashSkillDirectory(path);
    } catch (error) {
      throw new Error(`无法确认本地 Skill 是否被修改: ${error.message}`);
    }
    if (currentHash !== record.content_sha256) {
      throw new Error(
        `本地 Skill「${slug}」安装后被修改过，为防止丢失改动，已停止。`
        + `\n请先备份 ${path}，确认覆盖后再加 --force。`
      );
    }
  }
}

async function downloadSkillBundle(slug, target) {
  const key = getKey();
  if (!key) {
    throw new Error("下载 Skill 需 API Key。运行 `manturhub login`，或设置环境变量 MANTURHUB_KEY。");
  }
  const url = `${getBaseUrl()}/api/v1/skills/${encodeURIComponent(slug)}/download`;
  const response = await fetch(url, {
    headers: { "x-api-key": key, ...CLI_SKILL_HEADERS },
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
  });
  if (response.status === 401) throw new Error("API Key 无效或未授权（401）。");
  if (response.status === 404) {
    throw new Error(`Skill 不存在: ${slug}（用 \`manturhub skill ls\` 看可用列表）`);
  }
  let packageResponse;
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    if (!location) throw new Error("下载重定向缺少 Location 头");
    packageResponse = await fetch(assertSecureDownloadUrl(location), {
      signal: AbortSignal.timeout(120000),
    });
  } else if (response.ok) {
    packageResponse = response;
  } else {
    throw new Error(`下载失败（HTTP ${response.status}）`);
  }
  await downloadResponseToFile(packageResponse, target);
}

function stageDirectoryReplacement(source, destination) {
  mkdirSync(dirname(destination), { recursive: true });
  const backup = `${destination}.manturhub-backup-${process.pid}-${Date.now()}`;
  const existed = existsSync(destination);
  if (existed) renameSync(destination, backup);
  try {
    cpSync(source, destination, { recursive: true, force: true });
    return { destination, backup, existed };
  } catch (error) {
    rmSync(destination, { recursive: true, force: true });
    if (existed && existsSync(backup)) renameSync(backup, destination);
    throw error;
  }
}

function rollbackReplacements(replacements) {
  for (const replacement of [...replacements].reverse()) {
    rmSync(replacement.destination, { recursive: true, force: true });
    if (replacement.existed && existsSync(replacement.backup)) {
      renameSync(replacement.backup, replacement.destination);
    }
  }
}

function removeReplacementBackups(replacements) {
  for (const replacement of replacements) {
    try {
      if (replacement.existed) {
        rmSync(replacement.backup, { recursive: true, force: true });
      }
    } catch {
      /* 安装已成功且状态已落盘，备份清理失败不回滚已完成安装 */
    }
  }
}

// `manturhub skill ls` — 列出平台上线 Skill（公开元数据，无需 key；
// 配了 key 则带上——管理员租户的 key 能看到 admin 专属 Skill）。
export async function skillLs({ json = false } = {}) {
  let skills;
  try {
    skills = await fetchOnlineSkills();
  } catch (error) {
    fail(error.message);
  }
  if (json) {
    console.log(JSON.stringify({ skills }, null, 2));
    return;
  }
  console.log(`ManturHub 上线 Skill（${skills.length} 个）:\n`);
  for (const skill of skills) {
    const slug = String(skill.slug || "").padEnd(22);
    const category = skill.category ? `[${skill.category}]` : "";
    const version = skill.version ? `v${skill.version}` : "";
    console.log(`  ${slug} ${skill.name || ""}   ${category} ${version}`.trimEnd());
  }
  console.log("\n用 `manturhub skill add <slug>` 自动识别 Agent；也可用 `--client` 明确指定。");
}

// 从 ManturHub 在线 Skill 真源安装，并记录线上版本、来源环境和本地内容哈希。
export async function skillAdd(
  slug,
  client,
  { force = false, action = "install" } = {}
) {
  if (!slug) {
    fail("用法: manturhub skill add <slug>   （先 `manturhub skill ls` 看可用 Skill）");
  }
  try {
    validateSlug(slug, "Skill ID");
  } catch (error) {
    fail(error.message);
  }

  let detail;
  let target;
  try {
    [detail, target] = await Promise.all([
      fetchSkillDetail(slug),
      resolveTargetClient(slug, client, action),
    ]);
  } catch (error) {
    fail(error.message);
  }
  const selectedClient = target.client;
  if (target.detected) console.log(`✓ 已识别 Agent：${displayClient(selectedClient)}`);

  const baseUrl = getBaseUrl();
  const state = loadSkillState();
  const destinations = destinationClients(selectedClient).map((destinationClient) => ({
    client: destinationClient,
    path: skillDestination(slug, destinationClient),
  }));
  try {
    assertSafeToReplace(destinations, slug, state, baseUrl, force);
  } catch (error) {
    fail(error.message);
  }

  const tempDir = mkdtempSync(join(tmpdir(), "manturhub-skill-"));
  const bundle = join(tempDir, `${slug}.zip`);
  const staged = join(tempDir, "staged");
  let installError = null;
  try {
    await downloadSkillBundle(slug, bundle);
    extractZipSafely(bundle, staged);
    const bundleMetadata = readInstalledSkillMetadata(staged);
    if (bundleMetadata.name !== slug) {
      throw new Error(
        `安装包 name 与请求不一致（请求 ${slug}，安装包 ${bundleMetadata.name || "缺失"}）`
      );
    }
    if (bundleMetadata.version !== detail.version) {
      throw new Error(
        `安装包 version 与线上元数据不一致（线上 ${detail.version}，安装包 ${bundleMetadata.version || "缺失"}）`
      );
    }
    const contentSha256 = hashSkillDirectory(staged);
    const bundleSha256 = createHash("sha256").update(readFileSync(bundle)).digest("hex");
    const installedAt = new Date().toISOString();
    const replacements = [];
    try {
      for (const destination of destinations) {
        replacements.push(stageDirectoryReplacement(staged, destination.path));
        setSkillRecord(state, {
          slug,
          client: destination.client,
          version: detail.version,
          base_url: baseUrl,
          bundle_sha256: bundleSha256,
          content_sha256: contentSha256,
          installed_at: installedAt,
          path: destination.path,
        });
      }
      saveSkillState(state);
    } catch (error) {
      rollbackReplacements(replacements);
      throw error;
    }
    removeReplacementBackups(replacements);
  } catch (error) {
    installError = error;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  if (installError) {
    fail(`${action === "update" ? "更新" : "安装"}失败: ${installError.message}`);
  }

  for (const destination of destinations) {
    console.log(`✓ 已${action === "update" ? "更新" : "安装"} Skill「${slug}」v${detail.version} → ${destination.path}`);
  }
  console.log("  重启对应 Agent 后，用自然语言描述任务即可使用。");
}

export async function skillUpdate(slug, client, { force = false } = {}) {
  if (!slug) fail("用法: manturhub skill update <slug> [--client ...] [--force]");
  await skillAdd(slug, client, { force, action: "update" });
}

export async function skillOutdated({ json = false } = {}) {
  let skills;
  try {
    skills = await fetchOnlineSkills();
  } catch (error) {
    fail(error.message);
  }
  const baseUrl = getBaseUrl();
  const statuses = collectInstalledSkillStatuses(skills, baseUrl);
  if (json) {
    console.log(JSON.stringify({ base_url: baseUrl, skills: statuses }, null, 2));
    return;
  }
  if (!statuses.length) {
    console.log("当前 Agent 尚未安装 ManturHub 在线 Skill。");
    return;
  }
  console.log(`已安装 Skill 与线上版本（${baseUrl}）:\n`);
  const labels = {
    current: "已是最新版",
    outdated: "可更新",
    ahead: "本地版本更高",
    "other-environment": "来自其他环境",
    unknown: "版本无法比较",
  };
  for (const item of statuses) {
    const local = item.local_version ? `v${item.local_version}` : "未知";
    const modified = item.modified ? "；本地有修改" : "";
    const untracked = item.tracked ? "" : "；旧安装未纳管";
    console.log(
      `  ${item.slug} [${displayClient(item.client)}]  本地 ${local} → 线上 v${item.online_version}`
      + `  ${labels[item.status] || item.status}${untracked}${modified}`
    );
  }
  const actionable = statuses.filter((item) =>
    item.status === "outdated" || item.status === "other-environment" || !item.tracked
  );
  if (actionable.length) {
    console.log("\n更新: manturhub skill update <slug>");
    if (statuses.some((item) => !item.tracked || item.modified)) {
      console.log("旧安装或本地有修改时会停止覆盖；备份后可明确使用 --force。");
    }
  }
}
