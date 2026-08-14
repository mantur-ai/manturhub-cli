function typeName(value) {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

function normalizeTypeToken(type) {
  const t = String(type || "").toLowerCase();
  if (t.endsWith("[]") || t.startsWith("array")) return "array";
  if (t.includes("integer") || t === "int") return "integer";
  if (t.includes("number") || t === "float" || t === "double") return "number";
  if (t.includes("boolean") || t === "bool") return "boolean";
  if (t.includes("object") || t === "json") return "object";
  if (t.includes("string") || t === "url") return "string";
  return null;
}

function normalizeTypes(type) {
  const declared = Array.isArray(type)
    ? type
    : String(type || "").split(/\s*\|\s*/);
  return [...new Set(declared.map(normalizeTypeToken).filter(Boolean))];
}

function coerceValue(value, expectedTypes, name) {
  if (typeof value !== "string" || !expectedTypes.length) return value;
  if (expectedTypes.some((expected) => matchesType(value, expected))) return value;
  const expected = expectedTypes[0];
  if (expected === "boolean") {
    if (value === "true") return true;
    if (value === "false") return false;
    throw new Error(`参数 ${name} 必须是 true 或 false`);
  }
  if (expected === "integer" || expected === "number") {
    const number = Number(value);
    if (!Number.isFinite(number) || (expected === "integer" && !Number.isInteger(number))) {
      throw new Error(`参数 ${name} 必须是${expected === "integer" ? "整数" : "数字"}`);
    }
    return number;
  }
  if (expected === "array" || expected === "object") {
    try {
      return JSON.parse(value);
    } catch {
      throw new Error(`参数 ${name} 必须是合法 JSON ${expected === "array" ? "数组" : "对象"}`);
    }
  }
  return value;
}

function matchesType(value, expected) {
  if (!expected) return true;
  if (expected === "array") return Array.isArray(value);
  if (expected === "integer") return Number.isInteger(value);
  if (expected === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  return typeof value === expected;
}

export function validateParams(body, schema, { coerceStrings = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("算子参数必须是 JSON 对象");
  }
  const fields = Array.isArray(schema?.fields) ? schema.fields : [];
  if (!fields.length) return body;

  const byName = new Map(fields.map((field) => [String(field.name), field]));
  const unknown = Object.keys(body).filter((name) => !byName.has(name));
  if (unknown.length) {
    throw new Error(`未知参数: ${unknown.join(", ")}。请先运行 manturhub describe 查看精确字段`);
  }
  const missing = fields
    .filter((field) => field.required && !Object.hasOwn(body, field.name))
    .map((field) => field.name);
  if (missing.length) throw new Error(`缺少必填参数: ${missing.join(", ")}`);

  const result = { ...body };
  for (const [name, value] of Object.entries(result)) {
    const field = byName.get(name);
    const expectedTypes = normalizeTypes(field.type);
    const checked = coerceStrings ? coerceValue(value, expectedTypes, name) : value;
    if (expectedTypes.length && !expectedTypes.some((expected) => matchesType(checked, expected))) {
      throw new Error(
        `参数 ${name} 类型错误：需要 ${expectedTypes.join(" 或 ")}，收到 ${typeName(checked)}`
      );
    }
    if (typeof checked === "string") {
      const length = Array.from(checked).length;
      const minLength = field.minLength == null ? Number.NaN : Number(field.minLength);
      const maxLength = field.maxLength == null ? Number.NaN : Number(field.maxLength);
      if (Number.isFinite(minLength) && length < minLength) {
        throw new Error(`参数 ${name} 长度不能少于 ${minLength} 个字符`);
      }
      if (Number.isFinite(maxLength) && length > maxLength) {
        throw new Error(`参数 ${name} 长度不能超过 ${maxLength} 个字符`);
      }
    }
    if (typeof checked === "number") {
      const minimum = field.minimum == null ? Number.NaN : Number(field.minimum);
      const maximum = field.maximum == null ? Number.NaN : Number(field.maximum);
      if (Number.isFinite(minimum) && checked < minimum) {
        throw new Error(`参数 ${name} 不能小于 ${minimum}`);
      }
      if (Number.isFinite(maximum) && checked > maximum) {
        throw new Error(`参数 ${name} 不能大于 ${maximum}`);
      }
    }
    if (Array.isArray(field.enum) && !field.enum.includes(checked)) {
      throw new Error(`参数 ${name} 只能是: ${field.enum.join(" | ")}`);
    }
    result[name] = checked;
  }
  return result;
}

export function parseDynamicParams(tokens) {
  const body = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--no-wait") continue;
    if (token === "--confirm") {
      if (tokens[i + 1] === undefined || tokens[i + 1].startsWith("--")) {
        throw new Error("参数 --confirm 缺少值");
      }
      i++;
      continue;
    }
    if (token?.startsWith("--confirm=")) continue;
    if (!token?.startsWith("--")) throw new Error(`无法识别的参数: ${token}`);
    const equals = token.indexOf("=");
    if (equals > 2) {
      body[token.slice(2, equals)] = token.slice(equals + 1);
      continue;
    }
    const value = tokens[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`参数 ${token} 缺少值`);
    }
    body[token.slice(2)] = value;
    i++;
  }
  return body;
}
