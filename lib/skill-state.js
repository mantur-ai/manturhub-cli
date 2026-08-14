import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";

const STATE_VERSION = 1;
const STATE_DIR = join(homedir(), ".manturhub");
const STATE_FILE = join(STATE_DIR, "installed-skills.json");

export const CORE_SKILL_SLUG = "manturhub";

export function skillDestination(slug, client) {
  if (client === "codex") return join(homedir(), ".agents", "skills", slug);
  if (client === "claude-code") return join(homedir(), ".claude", "skills", slug);
  throw new Error(`不支持的 Skill 客户端: ${client}`);
}

export function destinationClients(client) {
  return client === "all" ? ["claude-code", "codex"] : [client];
}

function stateKey(slug, client) {
  return `${client}:${slug}`;
}

export function loadSkillState() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    return {
      state_version: STATE_VERSION,
      skills: parsed && typeof parsed.skills === "object" ? parsed.skills : {},
    };
  } catch {
    return { state_version: STATE_VERSION, skills: {} };
  }
}

export function getSkillRecord(state, slug, client) {
  return state.skills[stateKey(slug, client)] || null;
}

export function setSkillRecord(state, record) {
  state.skills[stateKey(record.slug, record.client)] = record;
}

export function saveSkillState(state) {
  mkdirSync(STATE_DIR, { recursive: true });
  const temp = join(STATE_DIR, `.${basename(STATE_FILE)}.${process.pid}.tmp`);
  writeFileSync(temp, JSON.stringify({ state_version: STATE_VERSION, skills: state.skills }, null, 2), {
    mode: 0o600,
  });
  renameSync(temp, STATE_FILE);
  try {
    chmodSync(STATE_FILE, 0o600);
  } catch {
    /* best-effort on platforms without chmod */
  }
}

function walkFiles(root, current = root, result = []) {
  for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    const path = join(current, entry.name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`Skill 目录包含符号链接: ${path}`);
    if (stat.isDirectory()) walkFiles(root, path, result);
    else if (stat.isFile()) result.push({ path, name: relative(root, path).replaceAll("\\", "/") });
    else throw new Error(`Skill 目录包含不支持的文件类型: ${path}`);
  }
  return result;
}

export function hashSkillDirectory(dir) {
  const hash = createHash("sha256");
  for (const file of walkFiles(dir)) {
    hash.update(file.name);
    hash.update("\0");
    hash.update(readFileSync(file.path));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function readInstalledSkillMetadata(dir) {
  try {
    const text = readFileSync(join(dir, "SKILL.md"), "utf8");
    const frontmatter = text.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/)?.[1] || "";
    const field = (name) =>
      frontmatter.match(new RegExp(`^${name}:\\s*["']?([^"'\\s]+)["']?\\s*$`, "m"))?.[1] || null;
    return { name: field("name"), version: field("version") };
  } catch {
    return { name: null, version: null };
  }
}

export function readInstalledSkillVersion(dir) {
  return readInstalledSkillMetadata(dir).version;
}

function parseSemver(value) {
  const match = String(value || "").trim().match(
    /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
  );
  if (!match) return null;
  return {
    numbers: match.slice(1, 4).map(Number),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function compareSkillVersions(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return String(left || "") === String(right || "") ? 0 : null;
  for (let i = 0; i < 3; i++) {
    if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] > b.numbers[i] ? 1 : -1;
  }
  if (!a.prerelease.length || !b.prerelease.length) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length ? -1 : 1;
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    if (a.prerelease[i] === undefined) return -1;
    if (b.prerelease[i] === undefined) return 1;
    if (a.prerelease[i] === b.prerelease[i]) continue;
    const an = /^\d+$/.test(a.prerelease[i]);
    const bn = /^\d+$/.test(b.prerelease[i]);
    if (an && bn) return Number(a.prerelease[i]) > Number(b.prerelease[i]) ? 1 : -1;
    if (an !== bn) return an ? -1 : 1;
    return a.prerelease[i] > b.prerelease[i] ? 1 : -1;
  }
  return 0;
}

export function collectInstalledSkillStatuses(onlineSkills, baseUrl) {
  const state = loadSkillState();
  const statuses = [];
  for (const skill of onlineSkills) {
    if (!skill?.slug || !skill?.version || skill.kind === "suite") continue;
    for (const client of ["codex", "claude-code"]) {
      const path = skillDestination(skill.slug, client);
      if (!existsSync(path)) continue;
      const record = getSkillRecord(state, skill.slug, client);
      const localVersion = record?.version || readInstalledSkillVersion(path);
      let status = "unknown";
      let modified = null;
      const tracked = Boolean(record);
      const compared = compareSkillVersions(skill.version, localVersion);
      if (record && record.base_url !== baseUrl) {
        status = "other-environment";
      } else {
        if (record) {
          try {
            modified = hashSkillDirectory(path) !== record.content_sha256;
          } catch {
            modified = true;
          }
        }
        if (compared === 1) status = "outdated";
        else if (compared === 0) status = "current";
        else if (compared === -1) status = "ahead";
      }
      statuses.push({
        slug: skill.slug,
        name: skill.name || skill.slug,
        client,
        path,
        local_version: localVersion,
        online_version: skill.version,
        status,
        tracked,
        modified,
      });
    }
  }
  return statuses;
}

export function skillStatePath() {
  return STATE_FILE;
}
