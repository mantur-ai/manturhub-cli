import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getBaseUrl } from "./config.js";

const DIR = join(homedir(), ".manturhub");
const CACHE = join(DIR, "skill-update-check.json");

function readPrevious() {
  try {
    return JSON.parse(readFileSync(CACHE, "utf8"));
  } catch {
    return {};
  }
}

const baseUrl = getBaseUrl();
try {
  const url = new URL("/api/v1/skills", `${baseUrl}/`);
  const response = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: {
      Accept: "application/json",
      "X-ManturHub-Client": "cli",
    },
  });
  mkdirSync(DIR, { recursive: true });
  if (response.ok) {
    const json = await response.json();
    const skills = (json.skills || json || [])
      .filter((item) => item?.kind !== "suite" && item?.slug && item?.version)
      .map((item) => ({
        slug: item.slug,
        name: item.name || item.slug,
        version: item.version,
        kind: item.kind || "skill",
      }));
    writeFileSync(
      CACHE,
      JSON.stringify({ base_url: baseUrl, checked_at: Date.now(), skills })
    );
  } else {
    const previous = readPrevious();
    writeFileSync(
      CACHE,
      JSON.stringify({
        ...(previous.base_url === baseUrl ? previous : {}),
        base_url: baseUrl,
        checked_at: Date.now(),
      })
    );
  }
} catch {
  try {
    mkdirSync(DIR, { recursive: true });
    const previous = readPrevious();
    writeFileSync(
      CACHE,
      JSON.stringify({
        ...(previous.base_url === baseUrl ? previous : {}),
        base_url: baseUrl,
        checked_at: Date.now(),
      })
    );
  } catch {
    /* ignore */
  }
}
