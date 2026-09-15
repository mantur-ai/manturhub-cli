import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { compareSkillVersions } from "../lib/skill-state.js";

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "bin", "cli.js");

function makeBundle(temp, slug, version, marker) {
  const source = mkdtempSync(join(temp, "bundle-source-"));
  const zip = join(temp, `skill-${version}.zip`);
  writeFileSync(
    join(source, "SKILL.md"),
    `---\nname: ${slug}\nversion: ${version}\n---\n\n${marker}\n`
  );
  execFileSync("zip", ["-q", "-r", zip, "."], { cwd: source });
  rmSync(source, { recursive: true, force: true });
  return readFileSync(zip);
}

test("semantic Skill versions compare without treating older online versions as updates", () => {
  assert.equal(compareSkillVersions("1.2.0", "1.1.9"), 1);
  assert.equal(compareSkillVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareSkillVersions("1.0.0-beta.2", "1.0.0-beta.1"), 1);
  assert.equal(compareSkillVersions("1.0.0", "1.0.0-beta.2"), 1);
  assert.equal(compareSkillVersions("1.0.0", "1.1.0"), -1);
});

for (const apiKey of ["test-key", ""]) {
test(`Skill install/update protects local edits with ${apiKey ? "authenticated" : "anonymous"} downloads`, async () => {
  const temp = mkdtempSync(join(tmpdir(), "manturhub-skill-update-test-"));
  const home = join(temp, "home");
  let version = "1.0.0";
  let bundle = makeBundle(temp, "demo-skill", version, "first");

  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/v1/skills") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        skills: [{ slug: "demo-skill", name: "演示 Skill", version, kind: "skill" }],
      }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/skills/demo-skill") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        slug: "demo-skill",
        name: "演示 Skill",
        version,
        kind: "skill",
      }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/skills/demo-skill/download") {
      if (req.headers["x-api-key"] !== (apiKey || undefined)) {
        res.statusCode = 401;
        res.end();
        return;
      }
      res.setHeader("content-type", "application/zip");
      res.setHeader("content-length", bundle.length);
      res.end(bundle);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  const env = {
    ...process.env,
    HOME: home,
    MANTURHUB_BASE: base,
    MANTURHUB_KEY: apiKey,
    MANTURHUB_DISABLE_UPDATE_CHECK: "1",
  };
  const installed = join(home, ".agents", "skills", "demo-skill", "SKILL.md");
  const stateFile = join(home, ".manturhub", "installed-skills.json");

  try {
    const added = await execFileAsync(
      process.execPath,
      [cli, "skill", "add", "demo-skill", "--client", "codex"],
      { env }
    );
    assert.match(added.stdout, /v1\.0\.0/);
    assert.match(readFileSync(installed, "utf8"), /first/);
    assert.equal(
      JSON.parse(readFileSync(stateFile, "utf8")).skills["codex:demo-skill"].version,
      "1.0.0"
    );

    let checked = await execFileAsync(
      process.execPath,
      [cli, "skill", "outdated", "--json"],
      { env }
    );
    assert.equal(JSON.parse(checked.stdout).skills[0].status, "current");

    version = "1.1.0";
    bundle = makeBundle(temp, "demo-skill", version, "second");
    checked = await execFileAsync(
      process.execPath,
      [cli, "skill", "outdated", "--json"],
      { env }
    );
    assert.equal(JSON.parse(checked.stdout).skills[0].status, "outdated");

    writeFileSync(installed, readFileSync(installed, "utf8") + "\n用户修改\n");
    await assert.rejects(
      () => execFileAsync(
        process.execPath,
        [cli, "skill", "update", "demo-skill"],
        { env }
      ),
      (error) => {
        assert.match(error.stderr, /安装后被修改过/);
        return true;
      }
    );
    assert.match(readFileSync(installed, "utf8"), /用户修改/);

    const updated = await execFileAsync(
      process.execPath,
      [cli, "skill", "update", "demo-skill", "--force"],
      { env }
    );
    assert.match(updated.stdout, /v1\.1\.0/);
    assert.match(readFileSync(installed, "utf8"), /second/);
    assert.doesNotMatch(readFileSync(installed, "utf8"), /用户修改/);
    assert.equal(
      JSON.parse(readFileSync(stateFile, "utf8")).skills["codex:demo-skill"].version,
      "1.1.0"
    );
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    rmSync(temp, { recursive: true, force: true });
  }
});

}

test("manturhub init installs the core Skill from the selected online environment", async () => {
  const temp = mkdtempSync(join(tmpdir(), "manturhub-core-skill-test-"));
  const home = join(temp, "home");
  const project = join(temp, "project");
  mkdirSync(project);
  const bundle = makeBundle(temp, "manturhub", "3.2.1", "online-core-marker");
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/v1/skills/manturhub") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ slug: "manturhub", name: "ManturHub", version: "3.2.1" }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/skills/manturhub/download") {
      res.setHeader("content-type", "application/zip");
      res.end(bundle);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const env = {
    ...process.env,
    HOME: home,
    MANTURHUB_BASE: `http://127.0.0.1:${address.port}`,
    MANTURHUB_KEY: "test-key",
    MANTURHUB_DISABLE_UPDATE_CHECK: "1",
  };
  try {
    const initialized = await execFileAsync(process.execPath, [cli, "init"], {
      cwd: project,
      env,
    });
    assert.match(initialized.stdout, /v3\.2\.1/);
    assert.match(
      readFileSync(join(home, ".agents", "skills", "manturhub", "SKILL.md"), "utf8"),
      /online-core-marker/
    );
    assert.match(
      readFileSync(join(home, ".claude", "skills", "manturhub", "SKILL.md"), "utf8"),
      /online-core-marker/
    );
    const state = JSON.parse(
      readFileSync(join(home, ".manturhub", "installed-skills.json"), "utf8")
    );
    assert.equal(state.skills["codex:manturhub"].version, "3.2.1");
    assert.equal(state.skills["claude-code:manturhub"].version, "3.2.1");
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    rmSync(temp, { recursive: true, force: true });
  }
});
