import fs from "fs";
import path from "path";

const CACHE_FILE = path.join(process.cwd(), ".classified_cache.json");
let cache = new Map();
let initialized = false;

async function init() {
  if (initialized) return;
  initialized = true;
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const raw = fs.readFileSync(CACHE_FILE, "utf8");
      const obj = JSON.parse(raw || "{}");
      cache = new Map(Object.entries(obj));
    }
  } catch (err) {
    // ignore — caching is best-effort
    console.error("Cache init error:", err?.message || err);
  }
}

function getCached(id) {
  if (!id) return null;
  return cache.get(id) || null;
}

async function setCached(id, value) {
  if (!id) return;
  cache.set(id, value);
  try {
    const obj = Object.fromEntries(cache.entries());
    fs.writeFileSync(CACHE_FILE, JSON.stringify(obj, null, 2), "utf8");
  } catch (err) {
    // ignore write errors in serverless environments
    console.error("Cache write error:", err?.message || err);
  }
}

export { init, getCached, setCached };
