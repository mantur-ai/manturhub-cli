import assert from "node:assert/strict";
import test from "node:test";
import { parseDynamicParams, validateParams } from "../lib/params.js";

const schema = {
  fields: [
    { name: "prompt", type: "string", required: true },
    { name: "count", type: "integer", required: false },
    { name: "enabled", type: "boolean", required: false },
    { name: "tags", type: "array", required: false },
    { name: "platforms", type: "string[] | string", required: false },
    { name: "mode", type: "string", enum: ["fast", "quality"], required: false },
    { name: "preview_text", type: "string", minLength: 15, maxLength: 20, required: false },
    { name: "duration", type: "integer", minimum: 5, maximum: 15, required: false },
  ],
};

test("dynamic flags support equals syntax and skip --no-wait", () => {
  assert.deepEqual(
    parseDynamicParams(["--prompt=hello", "--count", "2", "--no-wait"]),
    { prompt: "hello", count: "2" }
  );
});

test("dynamic flags reject missing values", () => {
  assert.throws(() => parseDynamicParams(["--prompt"]), /缺少值/);
});

test("schema validation coerces dynamic string values", () => {
  const result = validateParams(
    { prompt: "hello", count: "2", enabled: "true", tags: '["a"]' },
    schema,
    { coerceStrings: true }
  );
  assert.deepEqual(result, { prompt: "hello", count: 2, enabled: true, tags: ["a"] });
});

test("schema validation rejects unknown, missing, invalid type and enum", () => {
  assert.throws(() => validateParams({ prompt: "hello", typo: 1 }, schema), /未知参数: typo/);
  assert.throws(() => validateParams({}, schema), /缺少必填参数: prompt/);
  assert.throws(() => validateParams({ prompt: "hello", count: 1.2 }, schema), /类型错误/);
  assert.throws(() => validateParams({ prompt: "hello", mode: "slow" }, schema), /只能是/);
});

test("schema validation accepts explicitly declared union types", () => {
  assert.deepEqual(
    validateParams({ prompt: "hello", platforms: ["hg", "hm"] }, schema),
    { prompt: "hello", platforms: ["hg", "hm"] }
  );
  assert.deepEqual(
    validateParams({ prompt: "hello", platforms: "hg,hm" }, schema),
    { prompt: "hello", platforms: "hg,hm" }
  );
  assert.throws(
    () => validateParams({ prompt: "hello", platforms: 1 }, schema),
    /需要 array 或 string/
  );
});

test("schema validation enforces string length by Unicode characters", () => {
  assert.deepEqual(
    validateParams({ prompt: "hello", preview_text: "这是一段用于测试音色效果的完整中文文本" }, schema),
    { prompt: "hello", preview_text: "这是一段用于测试音色效果的完整中文文本" }
  );
  assert.throws(
    () => validateParams({ prompt: "hello", preview_text: "这段文字太短了" }, schema),
    /preview_text 长度不能少于 15 个字符/
  );
  assert.throws(
    () => validateParams({ prompt: "hello", preview_text: "这是一段明显超过二十个字符限制的中文试听文本内容" }, schema),
    /preview_text 长度不能超过 20 个字符/
  );
});

test("schema validation enforces numeric minimum and maximum", () => {
  assert.deepEqual(
    validateParams({ prompt: "hello", duration: 5 }, schema),
    { prompt: "hello", duration: 5 }
  );
  assert.throws(
    () => validateParams({ prompt: "hello", duration: 3 }, schema),
    /duration 不能小于 5/
  );
  assert.throws(
    () => validateParams({ prompt: "hello", duration: 16 }, schema),
    /duration 不能大于 15/
  );
});

test("schema-less operators still require an object body", () => {
  assert.deepEqual(validateParams({ prompt: "hello" }, null), { prompt: "hello" });
  assert.throws(() => validateParams([], null), /JSON 对象/);
});
