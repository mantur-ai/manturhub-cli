import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { hashSkillDirectory } from "../lib/skill-state.js";
import { readSkillRuntimeManifest } from "../lib/skill-runtime.js";

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "bin", "cli.js");

function installRuntimeSkill(home, { minimumCliVersion = "0.10.0", baseUrl = "http://127.0.0.1:8765" } = {}) {
  const slug = "demo-runtime";
  const skillDir = join(home, ".agents", "skills", slug);
  mkdirSync(join(skillDir, "runtime"), { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    "---\nname: demo-runtime\nversion: 1.0.0\n---\n"
  );
  writeFileSync(
    join(skillDir, "skill-runtime.json"),
    JSON.stringify({
      schema_version: 1,
      runtime: "node",
      minimum_cli_version: minimumCliVersion,
      entry: "runtime/runner.mjs",
      doctor_action: "doctor",
      run_action: "run",
      actions: ["doctor", "run", "echo"],
    }, null, 2)
  );
  writeFileSync(
    join(skillDir, "runtime", "runner.mjs"),
    `process.stderr.write("runtime progress\\n");
const [action, ...args] = process.argv.slice(2);
process.stdout.write(JSON.stringify({
  ok: true,
  action,
  args,
  project: process.env.MANTURHUB_PROJECT,
  base: process.env.MANTURHUB_BASE,
  skill: process.env.MANTURHUB_SKILL_SLUG,
}));
`
  );
  mkdirSync(join(home, ".manturhub"), { recursive: true });
  writeFileSync(
    join(home, ".manturhub", "installed-skills.json"),
    JSON.stringify({
      state_version: 1,
      skills: {
        "codex:demo-runtime": {
          slug,
          client: "codex",
          version: "1.0.0",
          base_url: baseUrl,
          content_sha256: hashSkillDirectory(skillDir),
          path: skillDir,
        },
      },
    }, null, 2)
  );
  return { slug, skillDir };
}

test("skill doctor/run/exec use a tracked allowlisted runtime without Python", async () => {
  const temp = mkdtempSync(join(tmpdir(), "manturhub skill runtime 中文 "));
  const home = join(temp, "home 用户");
  const project = join(temp, "项目 with spaces");
  const emptyPath = join(temp, "empty-path");
  mkdirSync(project, { recursive: true });
  mkdirSync(emptyPath);
  const { slug } = installRuntimeSkill(home);
  const env = {
    ...process.env,
    HOME: home,
    PATH: emptyPath,
    MANTURHUB_BASE: "http://127.0.0.1:8765",
    MANTURHUB_DISABLE_UPDATE_CHECK: "1",
  };
  try {
    const doctor = await execFileAsync(
      process.execPath,
      [cli, "skill", "doctor", slug, "--client", "codex", "--", "--stage", "video"],
      { env }
    );
    assert.deepEqual(JSON.parse(doctor.stdout), {
      ok: true,
      action: "doctor",
      args: ["--stage", "video"],
      project: process.cwd(),
      base: "http://127.0.0.1:8765",
      skill: slug,
    });
    assert.match(doctor.stderr, /runtime progress/);

    const run = await execFileAsync(
      process.execPath,
      [cli, "skill", "run", slug, "--project", project, "--client=codex"],
      { env }
    );
    assert.equal(JSON.parse(run.stdout).action, "run");
    assert.equal(JSON.parse(run.stdout).project, realpathSync(project));

    const executed = await execFileAsync(
      process.execPath,
      [cli, "skill", "exec", slug, "echo", "--client", "codex", "--project", project, "--", "中文", "a b"],
      { env }
    );
    assert.deepEqual(JSON.parse(executed.stdout).args, ["中文", "a b"]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("skill runtime rejects unknown actions, traversal and modified installs", async () => {
  const temp = mkdtempSync(join(tmpdir(), "manturhub-skill-runtime-safety-"));
  const home = join(temp, "home");
  const { slug, skillDir } = installRuntimeSkill(home);
  const env = {
    ...process.env,
    HOME: home,
    MANTURHUB_BASE: "http://127.0.0.1:8765",
    MANTURHUB_DISABLE_UPDATE_CHECK: "1",
  };
  try {
    await assert.rejects(
      () => execFileAsync(process.execPath, [cli, "skill", "exec", slug, "not-allowed", "--client", "codex"], { env }),
      (error) => {
        assert.match(error.stderr, /未声明 action/);
        return true;
      }
    );
    await assert.rejects(
      () => execFileAsync(process.execPath, [cli, "skill", "exec", slug, "../runner", "--client", "codex"], { env }),
      (error) => {
        assert.match(error.stderr, /action 格式不合法/);
        return true;
      }
    );
    writeFileSync(join(skillDir, "runtime", "runner.mjs"), "process.stdout.write('{}')\n");
    await assert.rejects(
      () => execFileAsync(process.execPath, [cli, "skill", "doctor", slug, "--client", "codex"], { env }),
      (error) => {
        assert.match(error.stderr, /内容哈希与安装记录不一致/);
        return true;
      }
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("skill runtime follows the tracked installation environment when no explicit base is set", async () => {
  const temp = mkdtempSync(join(tmpdir(), "manturhub-skill-runtime-base-"));
  const home = join(temp, "home");
  const { slug } = installRuntimeSkill(home, { baseUrl: "https://hub.mantur.cn" });
  const env = {
    ...process.env,
    HOME: home,
    MANTURHUB_DISABLE_UPDATE_CHECK: "1",
  };
  delete env.MANTURHUB_BASE;
  try {
    const result = await execFileAsync(
      process.execPath,
      [cli, "skill", "exec", slug, "echo", "--client", "codex"],
      { env }
    );
    assert.equal(JSON.parse(result.stdout).base, "https://hub.mantur.cn");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("runtime manifest rejects package escape and newer CLI requirements", () => {
  const temp = mkdtempSync(join(tmpdir(), "manturhub-runtime-manifest-"));
  try {
    writeFileSync(join(temp, "outside.mjs"), "export {};\n");
    writeFileSync(join(temp, "skill-runtime.json"), JSON.stringify({
      schema_version: 1,
      runtime: "node",
      minimum_cli_version: "0.10.0",
      entry: "../outside.mjs",
      actions: ["doctor"],
      doctor_action: "doctor",
    }));
    assert.throws(() => readSkillRuntimeManifest(temp, "0.10.0"), /包内相对路径/);

    mkdirSync(join(temp, "runtime"));
    writeFileSync(join(temp, "runtime", "runner.mjs"), "export {};\n");
    writeFileSync(join(temp, "skill-runtime.json"), JSON.stringify({
      schema_version: 1,
      runtime: "node",
      minimum_cli_version: "99.0.0",
      entry: "runtime/runner.mjs",
      actions: ["doctor"],
      doctor_action: "doctor",
    }));
    assert.throws(() => readSkillRuntimeManifest(temp, "0.10.0"), /需要 ManturHub CLI >= 99\.0\.0/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
