'use strict';
// Small filesystem, path and secret-redaction helpers shared by export and import.
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const readline = require('readline');

// ---------- locations ----------
function defaultLocations(homeDir = os.homedir()) {
  const appData =
    process.platform === 'win32'
      ? process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
      : process.platform === 'darwin'
        ? path.join(homeDir, 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return {
    homeDir,
    claudeHome: process.env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude'),
    claudeJson: path.join(homeDir, '.claude.json'),
    desktopConfig: path.join(appData, 'Claude', 'claude_desktop_config.json'),
  };
}

// Claude Code stores each project under ~/.claude/projects/<path with every non-alphanumeric char replaced by "-">
function encodeProjectPath(p) {
  return p.replace(/[^a-zA-Z0-9]/g, '-');
}

// ---------- fs ----------
async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function ensureDir(p) {
  await fsp.mkdir(p, { recursive: true });
}

async function* walk(dir) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) yield* walk(full);
    else if (e.isFile()) yield full;
  }
}

async function copyTree(src, dest, filter = () => true) {
  let n = 0;
  const st = await fsp.stat(src).catch(() => null);
  if (!st) return 0;
  if (st.isFile()) {
    await ensureDir(path.dirname(dest));
    await fsp.copyFile(src, dest);
    return 1;
  }
  for await (const f of walk(src)) {
    const rel = path.relative(src, f);
    if (!filter(rel, f)) continue;
    const out = path.join(dest, rel);
    await ensureDir(path.dirname(out));
    await fsp.copyFile(f, out);
    n++;
  }
  return n;
}

async function readJson(p, fallback = null) {
  try {
    return JSON.parse(await fsp.readFile(p, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(p, obj) {
  await ensureDir(path.dirname(p));
  await fsp.writeFile(p, JSON.stringify(obj, null, 2));
}

async function writeText(p, text) {
  await ensureDir(path.dirname(p));
  await fsp.writeFile(p, text);
}

async function* readJsonLines(file) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line);
    } catch {
      /* skip torn line */
    }
  }
}

async function dirSize(dir) {
  let total = 0;
  for await (const f of walk(dir)) {
    try {
      total += (await fsp.stat(f)).size;
    } catch {}
  }
  return total;
}

function safeName(s, max = 70) {
  const cleaned = String(s || 'untitled')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/[. ]+$/, '');
  return cleaned || 'untitled';
}

// Returns a path that does not exist yet by appending " (2)", " (3)" ...
function uniquePath(p, taken) {
  if (!taken.has(p)) {
    taken.add(p);
    return p;
  }
  const ext = path.extname(p);
  const base = p.slice(0, p.length - ext.length);
  for (let i = 2; ; i++) {
    const c = `${base} (${i})${ext}`;
    if (!taken.has(c)) {
      taken.add(c);
      return c;
    }
  }
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(1)} ${u[i]}`;
}

// ---------- secret redaction (for config files only, never transcripts) ----------
const SECRET_KEY = /(api[_-]?key|apikey|token|secret|password|passwd|credential|cookie|authorization|bearer|private[_-]?key|access[_-]?key|client[_-]?secret|^key$|^auth$)/i;
const SECRET_VALUE =
  /(sk-[A-Za-z0-9_-]{16,}|sk_(live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}|(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,})/;
const REDACTED = '<REDACTED - re-enter after migration>';

function redact(value, found = [], trail = '') {
  if (Array.isArray(value)) return value.map((v, i) => redact(v, found, `${trail}[${i}]`));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const here = trail ? `${trail}.${k}` : k;
      if (typeof v === 'string' && v && SECRET_KEY.test(k)) {
        out[k] = REDACTED;
        found.push(here);
      } else out[k] = redact(v, found, here);
    }
    return out;
  }
  if (typeof value === 'string' && SECRET_VALUE.test(value)) {
    found.push(trail);
    return value.replace(new RegExp(SECRET_VALUE.source, 'g'), REDACTED);
  }
  return value;
}

module.exports = {
  defaultLocations,
  encodeProjectPath,
  exists,
  ensureDir,
  walk,
  copyTree,
  readJson,
  writeJson,
  writeText,
  readJsonLines,
  dirSize,
  safeName,
  uniquePath,
  fmtBytes,
  redact,
  REDACTED,
};
