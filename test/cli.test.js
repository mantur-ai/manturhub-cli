import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "bin", "cli.js");

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

test("CLI supports machine discovery and validates paid calls before invoke", async () => {
  const invocations = [];
  let malformedChineseDetailRequests = 0;
  const uploaded = [];
  const presigns = [];
  let base;
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/v1/operators?status=online") {
      json(res, 200, {
        operators: [
          { id: "demo", name: "示例算子", cat: "text" },
          { id: "op.video.understand-v2", name: "视频/图像理解算子", cat: "text" },
        ],
      });
      return;
    }
    if (
      req.method === "GET"
      && req.url === `/api/v1/operators/${encodeURIComponent("视频/图像理解算子")}`
    ) {
      malformedChineseDetailRequests++;
      json(res, 400, { error: "BAD_REQUEST" });
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/operators/demo") {
      json(res, 200, {
        id: "demo",
        name: "示例算子",
        cat: "text",
        params_schema: {
          fields: [
            { name: "prompt", type: "string", required: true },
            { name: "count", type: "integer", required: false },
          ],
        },
      });
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/operators/op.video.understand-v2") {
      json(res, 200, {
        id: "op.video.understand-v2",
        name: "视频/图像理解算子",
        cat: "text",
        params_schema: {
          fields: [
            { name: "video_url", type: "string", required: true },
            { name: "prompt", type: "string", required: true },
          ],
        },
      });
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/me") {
      json(res, 200, { email: "test@example.com", balance: 100 });
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/skills") {
      json(res, 200, {
        skills: [
          { slug: "writing", name: "Writing", kind: "skill" },
          { slug: "team", name: "Team", kind: "suite" },
        ],
      });
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/operators/demo/quote") {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const body = JSON.parse(raw);
        const estimated = (body.count || 1) * 2;
        json(res, 200, {
          operator_id: "demo",
          estimated_dumplings: estimated,
          balance: 100,
          formula: `${body.count || 1} 项 × 2 馒头`,
          quote_id: "quote-test",
        });
      });
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/operators/demo/invoke") {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        invocations.push(JSON.parse(raw));
        json(res, 200, { ok: true });
      });
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/uploads/presign") {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const body = JSON.parse(raw);
        presigns.push(body);
        json(res, 200, {
          put_url: `${base}/upload-target`,
          access_url: `${base}/public/${encodeURIComponent(body.filename)}`,
        });
      });
      return;
    }
    if (req.method === "PUT" && req.url === "/upload-target") {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        uploaded.push({ content: raw, contentType: req.headers["content-type"] });
        res.statusCode = 200;
        res.end();
      });
      return;
    }
    json(res, 404, { error: "NOT_FOUND" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${address.port}`;
  const env = {
    ...process.env,
    MANTURHUB_BASE: base,
    MANTURHUB_KEY: "test-key",
    MANTURHUB_DISABLE_UPDATE_CHECK: "1",
  };

  try {
    const listed = await execFileAsync(process.execPath, [cli, "ls", "--json"], { env });
    assert.deepEqual(JSON.parse(listed.stdout), {
      operators: [
        { id: "demo", name: "示例算子", cat: "text" },
        { id: "op.video.understand-v2", name: "视频/图像理解算子", cat: "text" },
      ],
    });
    const humanList = await execFileAsync(process.execPath, [cli, "ls"], { env });
    assert.match(humanList.stdout, /示例算子\s+\[文本\]/);
    assert.doesNotMatch(humanList.stdout, /\bdemo\b/);
    const describedByChineseName = await execFileAsync(
      process.execPath,
      [cli, "describe", "视频/图像理解算子", "--json"],
      { env }
    );
    assert.equal(JSON.parse(describedByChineseName.stdout).id, "op.video.understand-v2");
    assert.equal(malformedChineseDetailRequests, 0);
    await assert.rejects(
      () => execFileAsync(process.execPath, [cli, "ls", "--typo"], { env }),
      (error) => {
        assert.match(error.stderr, /未知选项: --typo/);
        return true;
      }
    );

    await assert.rejects(
      () => execFileAsync(process.execPath, [cli, "run", "示例算子", "--prompt=hello", "--count", "2"], { env }),
      (error) => {
        assert.equal(error.code, 3);
        assert.match(error.stderr, /CONFIRMATION_REQUIRED/);
        assert.match(error.stderr, /4 馒头/);
        assert.match(error.stderr, /示例算子/);
        assert.match(error.stderr, /quote-test/);
        return true;
      }
    );
    assert.equal(invocations.length, 0);

    const called = await execFileAsync(
      process.execPath,
      [cli, "run", "示例算子", "--prompt=hello", "--count", "2", "--confirm", "quote-test"],
      { env }
    );
    assert.deepEqual(JSON.parse(called.stdout), { ok: true });
    assert.deepEqual(invocations, [{ prompt: "hello", count: 2 }]);

    await assert.rejects(
      () => execFileAsync(process.execPath, [cli, "run", "demo", "--promt", "hello"], { env }),
      (error) => {
        assert.match(error.stderr, /未知参数: promt/);
        return true;
      }
    );
    assert.equal(invocations.length, 1);

    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [cli, "run", "demo", "--json", '{"prompt":"hello"}', "--typo", "x"],
          { env }
        ),
      (error) => {
        assert.match(error.stderr, /未知选项: --typo/);
        return true;
      }
    );
    assert.equal(invocations.length, 1);

    const balance = await execFileAsync(process.execPath, [cli, "balance", "--json"], { env });
    assert.deepEqual(JSON.parse(balance.stdout), {
      email: "test@example.com",
      balance: 100,
      balance_usd: 1,
    });
    const skills = await execFileAsync(process.execPath, [cli, "skill", "ls", "--json"], { env });
    assert.deepEqual(JSON.parse(skills.stdout).skills.map((item) => item.slug), ["writing"]);
    const suites = await execFileAsync(process.execPath, [cli, "suite", "ls", "--json"], { env });
    assert.deepEqual(JSON.parse(suites.stdout).suites.map((item) => item.slug), ["team"]);

    const temp = mkdtempSync(join(tmpdir(), "manturhub-cli-test-"));
    const image = join(temp, "demo.png");
    const markdown = join(temp, "剧本.md");
    const workbook = join(temp, "资产.xlsx");
    writeFileSync(image, "streamed-upload");
    writeFileSync(markdown, "# 剧本");
    writeFileSync(workbook, "xlsx-fixture");
    try {
      const imageUpload = await execFileAsync(process.execPath, [cli, "upload", image], { env });
      const markdownUpload = await execFileAsync(process.execPath, [cli, "upload", markdown], { env });
      const workbookUpload = await execFileAsync(process.execPath, [cli, "upload", workbook], { env });
      assert.equal(imageUpload.stdout.trim(), `${base}/public/demo.png`);
      assert.equal(markdownUpload.stdout.trim(), `${base}/public/${encodeURIComponent("剧本.md")}`);
      assert.equal(workbookUpload.stdout.trim(), `${base}/public/${encodeURIComponent("资产.xlsx")}`);
      assert.deepEqual(presigns.map(({ filename, mime }) => ({ filename, mime })), [
        { filename: "demo.png", mime: "image/png" },
        { filename: "剧本.md", mime: "text/markdown" },
        {
          filename: "资产.xlsx",
          mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        },
      ]);
      assert.deepEqual(uploaded, [
        { content: "streamed-upload", contentType: "image/png" },
        { content: "# 剧本", contentType: "text/markdown" },
        {
          content: "xlsx-fixture",
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        },
      ]);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }

    const help = await execFileAsync(process.execPath, [cli, "run", "--help"], { env });
    assert.match(help.stdout, /manturhub run/);
    assert.match(help.stdout, /--confirm <quote_id>/);
    assert.match(help.stdout, /--no-wait/);
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }
});

test("CLI fails closed when asynchronous polling returns invalid responses", async () => {
  const operatorId = "op.test.async";
  let base;
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === `/api/v1/operators/${operatorId}`) {
      json(res, 200, {
        id: operatorId,
        name: "异步测试算子",
        params_schema: {
          fields: [{ name: "scenario", type: "string", required: true }],
        },
      });
      return;
    }
    if (req.method === "POST" && req.url === `/api/v1/operators/${operatorId}/invoke`) {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const scenario = JSON.parse(raw).scenario;
        json(res, 200, {
          job_id: `job-${scenario}`,
          poll_url: `${base}/poll/${scenario}`,
          _billing: { charged_dumplings: 2, final: false },
        });
      });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/poll/")) {
      const scenario = req.url.slice("/poll/".length);
      if (scenario === "404-html") {
        res.statusCode = 404;
        res.setHeader("content-type", "text/html");
        res.end("<html>not found</html>");
      } else if (scenario === "200-text") {
        res.setHeader("content-type", "text/plain");
        res.end("upstream unavailable");
      } else if (scenario === "no-status") {
        json(res, 200, { message: "temporary failure" });
      } else if (scenario === "unknown-status") {
        json(res, 200, { status: "mystery" });
      } else if (scenario === "failed") {
        json(res, 200, { status: "failed", error: "upstream failed" });
      } else {
        json(res, 200, { status: "completed", result: "ok" });
      }
      return;
    }
    json(res, 404, { error: "NOT_FOUND" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${address.port}`;
  const env = {
    ...process.env,
    MANTURHUB_BASE: base,
    MANTURHUB_KEY: "test-key",
    MANTURHUB_DISABLE_UPDATE_CHECK: "1",
  };

  const run = (scenario) =>
    execFileAsync(
      process.execPath,
      [cli, "run", operatorId, "--json", JSON.stringify({ scenario }), "--confirm", "quote-test"],
      { env }
    );

  try {
    for (const [scenario, message] of [
      ["404-html", /HTTP 404/],
      ["200-text", /JSON object/],
      ["no-status", /缺少合法的 status/],
      ["unknown-status", /未知状态/],
    ]) {
      await assert.rejects(
        () => run(scenario),
        (error) => {
          assert.equal(error.code, 1);
          assert.equal(error.stdout, "");
          assert.match(error.stderr, message);
          assert.match(error.stderr, /已提交/);
          assert.match(error.stderr, /请勿重新调用算子/);
          assert.match(error.stderr, new RegExp(`job-${scenario}`));
          assert.match(error.stderr, /manturhub status/);
          return true;
        }
      );
    }

    await assert.rejects(
      () => run("failed"),
      (error) => {
        assert.equal(error.code, 1);
        assert.equal(JSON.parse(error.stdout).status, "failed");
        return true;
      }
    );
    const completed = await run("completed");
    assert.deepEqual(JSON.parse(completed.stdout), {
      status: "completed",
      result: "ok",
      _billing: { charged_dumplings: 2, final: false },
    });
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }
});
