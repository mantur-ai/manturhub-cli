import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { getBaseUrl } from "./config.js";
import { collectInstalledSkillStatuses } from "./skill-state.js";

const CACHE = join(homedir(), ".manturhub", "skill-update-check.json");
const ONE_DAY = 24 * 60 * 60 * 1000;

// 与 CLI 自身更新检查一致：当前命令只读缓存并提示，过期后由后台短进程刷新。
export function maybeNotifySkillUpdates() {
  if (
    process.env.MANTURHUB_DISABLE_UPDATE_CHECK === "1"
    || process.env.MANTURHUB_DISABLE_SKILL_UPDATE_CHECK === "1"
  ) return;
  try {
    const baseUrl = getBaseUrl();
    let cache = {};
    if (existsSync(CACHE)) {
      try {
        cache = JSON.parse(readFileSync(CACHE, "utf8"));
      } catch {
        cache = {};
      }
    }
    if (cache.base_url === baseUrl && Array.isArray(cache.skills)) {
      const statuses = collectInstalledSkillStatuses(cache.skills, baseUrl);
      const outdated = statuses.filter((item) => item.status === "outdated");
      const untrackedCore = statuses.filter(
        (item) => item.slug === "manturhub" && !item.tracked
      );
      if (outdated.length) {
        process.stderr.write(
          `\n⚠ ${outdated.length} 个已安装的 ManturHub Skill 有更新。`
          + `\n  查看: manturhub skill outdated`
          + `\n  更新: manturhub skill update <slug>\n\n`
        );
      } else if (untrackedCore.length) {
        process.stderr.write(
          `\n⚠ 本地 ManturHub 核心 Skill 是旧安装，尚未记录线上版本。`
          + `\n  查看: manturhub skill outdated`
          + `\n  确认覆盖: manturhub skill update manturhub --force\n\n`
        );
      }
    }
    if (
      cache.base_url !== baseUrl
      || Date.now() - (cache.checked_at || 0) > ONE_DAY
    ) {
      const script = join(dirname(fileURLToPath(import.meta.url)), "skill-update-fetch.js");
      const child = spawn(process.execPath, [script], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    }
  } catch {
    /* 更新检查绝不影响正常命令 */
  }
}
