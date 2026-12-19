'use strict';
// Unpacks a migration bundle and restores Claude Code data on this computer.
// Never overwrites without a backup; never touches sign-in data (the user signs in to the new account themselves).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const extractZip = require('extract-zip');
const U = require('./util');
const { BUNDLE_DIR, FORMAT } = require('./export');

async function openBundle(zipPath, destParent, progress = () => {}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dest = path.resolve(destParent, `Imported ${stamp}`);
  let n = 0;
  await extractZip(zipPath, { dir: dest, onEntry: () => ++n % 200 === 0 && progress({ phase: 'unzip', msg: `Unpacking… ${n} files`, pct: 0.5 }) });
  let root = path.join(dest, BUNDLE_DIR);
  if (!(await U.exists(path.join(root, 'manifest.json')))) {
    const found = [];
    for await (const f of U.walk(dest)) if (path.basename(f) === 'manifest.json') found.push(f);
    if (!found.length) throw new Error('This zip is not a Carryover migration bundle (manifest.json missing).');
    root = path.dirname(found.sort((a, b) => a.length - b.length)[0]);
  }
  const manifest = await U.readJson(path.join(root, 'manifest.json'));
  if (!manifest || manifest.format !== FORMAT) throw new Error(`Unsupported bundle format: ${manifest && manifest.format}`);
  progress({ phase: 'unzip', msg: 'Unpacked', pct: 1 });
  return { root, manifest };
}

// ---------- merge helpers ----------
const sameFile = async (a, b) => {
  const [sa, sb] = await Promise.all([fsp.stat(a), fsp.stat(b)]);
  if (sa.size !== sb.size) return false;
  const h = async (p) => crypto.createHash('sha1').update(await fsp.readFile(p)).digest('hex');
  return (await h(a)) === (await h(b));
};

const withSuffix = (p, suffix) => {
  const ext = path.extname(p);
  return `${p.slice(0, p.length - ext.length)}${suffix}${ext}`;
};

function mergeDeep(existing, incoming, trail, needsSecrets) {
  if (Array.isArray(existing) && Array.isArray(incoming)) {
    const seen = new Set(existing.map((x) => JSON.stringify(x)));
    return [...existing, ...incoming.filter((x) => x !== U.REDACTED && !seen.has(JSON.stringify(x)))];
  }
  if (existing && incoming && typeof existing === 'object' && typeof incoming === 'object' && !Array.isArray(existing) && !Array.isArray(incoming)) {
    const out = { ...existing };
    for (const [k, v] of Object.entries(incoming)) {
      const here = trail ? `${trail}.${k}` : k;
      if (typeof v === 'string' && v.includes(U.REDACTED)) {
        if (!(k in existing)) needsSecrets.push(here);
        continue;
      }
      const fresh = v && typeof v === 'object' && !Array.isArray(v) ? mergeDeep({}, v, here, needsSecrets) : v;
      out[k] = k in existing ? mergeDeep(existing[k], v, here, needsSecrets) : fresh;
    }
    return out;
  }
  return existing === undefined ? incoming : existing; // this computer's value wins
}

function hasRedacted(v) {
  return JSON.stringify(v || {}).includes(U.REDACTED);
}

// ---------- restore ----------
async function restoreClaudeCode(root, manifest, loc = U.defaultLocations(), progress = () => {}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupDir = path.join(loc.claudeHome, 'backups', `carryover-${stamp}`);
  const report = { added: 0, updated: 0, same: 0, merged: [], conflicts: [], needsSecrets: [], projectFilesRestored: [], projectFilesMissing: [], backupDir, pathRewrite: null };

  const oldHome = manifest.source.homeDir;
  const newHome = loc.homeDir;
  const rewrite = !!oldHome && path.resolve(oldHome) !== path.resolve(newHome);
  if (rewrite) report.pathRewrite = { from: oldHome, to: newHome };
  const encOld = U.encodeProjectPath(oldHome || '');
  const encNew = U.encodeProjectPath(newHome);
  const jsOld = JSON.stringify(oldHome || '').slice(1, -1);
  const jsNew = JSON.stringify(newHome).slice(1, -1);
  const mapPath = (p) => (rewrite && p && p.startsWith(oldHome) ? path.join(newHome, ...p.slice(oldHome.length).split(/[\\/]/).filter(Boolean)) : p);
  const mapProjectDir = (d) => (rewrite && d.startsWith(encOld) ? encNew + d.slice(encOld.length) : d);

  const backup = async (file) => {
    const relp = path.relative(loc.claudeHome, file);
    const dest = relp.startsWith('..') ? path.join(backupDir, 'outside', path.basename(file)) : path.join(backupDir, relp);
    await U.ensureDir(path.dirname(dest));
    await fsp.copyFile(file, dest);
  };
  const writeIncoming = async (src, dest) => {
    await U.ensureDir(path.dirname(dest));
    if (rewrite && /\.(jsonl|json|md)$/i.test(src)) {
      const text = await fsp.readFile(src, 'utf8');
      await fsp.writeFile(dest, text.split(jsOld).join(jsNew));
    } else await fsp.copyFile(src, dest);
  };

  // 1. ~/.claude contents
  const home = path.join(root, 'claude-code', 'home');
  const files = [];
  for await (const f of U.walk(home)) files.push(f);
  for (let i = 0; i < files.length; i++) {
    const src = files[i];
    if (i % 50 === 0) progress({ phase: 'restore', msg: `Restoring Claude Code files ${i + 1} of ${files.length}`, pct: 0.8 * (i / Math.max(1, files.length)) });
    const parts = path.relative(home, src).split(path.sep);
    if (parts[0] === 'projects' && parts[1]) parts[1] = mapProjectDir(parts[1]);
    const relp = parts.join(path.sep);
    const dest = path.join(loc.claudeHome, relp);

    if (!(await U.exists(dest))) {
      if (/^settings(\.local)?\.json$/.test(relp)) {
        const j = await U.readJson(src, {});
        const needs = [];
        await U.writeJson(dest, mergeDeep({}, j, relp, needs));
        report.needsSecrets.push(...needs);
      } else await writeIncoming(src, dest);
      report.added++;
      continue;
    }
    if (!rewrite && (await sameFile(src, dest))) {
      report.same++;
      continue;
    }
    if (/^settings(\.local)?\.json$/.test(relp)) {
      const [cur, inc] = [await U.readJson(dest, {}), await U.readJson(src, {})];
      await backup(dest);
      await U.writeJson(dest, mergeDeep(cur, inc, relp, report.needsSecrets));
      report.merged.push(relp);
    } else if (relp === 'history.jsonl') {
      const cur = (await fsp.readFile(dest, 'utf8')).split('\n').filter(Boolean);
      const have = new Set(cur);
      const inc = (await fsp.readFile(src, 'utf8')).split('\n').filter((l) => l && !have.has(l));
      if (inc.length) {
        await backup(dest);
        await fsp.writeFile(dest, [...inc, ...cur].join('\n') + '\n');
        report.merged.push(relp);
      } else report.same++;
    } else if (relp.endsWith('.jsonl')) {
      // Session logs only grow, so the bigger copy holds everything the smaller one has.
      if ((await fsp.stat(src)).size > (await fsp.stat(dest)).size) {
        await backup(dest);
        await writeIncoming(src, dest);
        report.updated++;
      } else report.same++;
    } else {
      const alt = withSuffix(dest, '.from-old-account');
      await writeIncoming(src, alt);
      report.conflicts.push(path.relative(loc.claudeHome, alt));
    }
  }

  // 2. MCP servers -> ~/.claude.json and Claude Desktop config (add missing servers only)
  progress({ phase: 'restore', msg: 'Merging MCP server settings…', pct: 0.85 });
  const mcp = await U.readJson(path.join(root, 'claude-code', 'mcp', 'claude.json.mcp.json'));
  if (mcp) {
    const cur = (await U.readJson(loc.claudeJson)) || {};
    if (await U.exists(loc.claudeJson)) await backup(loc.claudeJson);
    cur.mcpServers ||= {};
    for (const [name, cfg] of Object.entries(mcp.mcpServers || {})) {
      if (cur.mcpServers[name]) continue;
      cur.mcpServers[name] = cfg;
      if (hasRedacted(cfg)) report.needsSecrets.push(`~/.claude.json → mcpServers.${name}`);
    }
    cur.projects ||= {};
    for (const [proj, v] of Object.entries(mcp.projects || {})) {
      const key = mapPath(proj);
      const p = (cur.projects[key] ||= {});
      p.mcpServers ||= {};
      for (const [name, cfg] of Object.entries(v.mcpServers || {})) {
        if (p.mcpServers[name]) continue;
        p.mcpServers[name] = cfg;
        if (hasRedacted(cfg)) report.needsSecrets.push(`~/.claude.json → projects["${key}"].mcpServers.${name}`);
      }
    }
    await U.writeJson(loc.claudeJson, cur);
    report.merged.push('~/.claude.json (MCP servers)');
  }
  const desk = await U.readJson(path.join(root, 'claude-desktop', 'claude_desktop_config.json'));
  if (desk && desk.mcpServers) {
    const cur = (await U.readJson(loc.desktopConfig)) || {};
    if (await U.exists(loc.desktopConfig)) await backup(loc.desktopConfig);
    cur.mcpServers ||= {};
    for (const [name, cfg] of Object.entries(desk.mcpServers)) {
      if (cur.mcpServers[name]) continue;
      cur.mcpServers[name] = cfg;
      if (hasRedacted(cfg)) report.needsSecrets.push(`claude_desktop_config.json → mcpServers.${name}`);
    }
    await U.writeJson(loc.desktopConfig, cur);
    report.merged.push('claude_desktop_config.json (MCP servers)');
  }

  // 3. Files that lived inside project folders (CLAUDE.md, .claude/, .mcp.json)
  progress({ phase: 'restore', msg: 'Restoring project instructions…', pct: 0.92 });
  for (const p of manifest.projects || []) {
    if (!p.projectFiles) continue;
    const target = mapPath(p.cwd);
    if (!target || !(await U.exists(target))) {
      report.projectFilesMissing.push({ cwd: target || p.cwd, archived: p.projectFiles });
      continue;
    }
    const srcDir = path.join(root, p.projectFiles);
    for await (const f of U.walk(srcDir)) {
      const dest = path.join(target, path.relative(srcDir, f));
      if (!(await U.exists(dest))) await writeIncoming(f, dest);
      else if (!(await sameFile(f, dest))) await writeIncoming(f, withSuffix(dest, '.from-old-account'));
      if (path.basename(f) === '.mcp.json' && (await fsp.readFile(f, 'utf8')).includes(U.REDACTED)) report.needsSecrets.push(`${target}${path.sep}.mcp.json`);
    }
    report.projectFilesRestored.push(target);
  }

  progress({ phase: 'restore', msg: 'Done', pct: 1 });
  return report;
}

module.exports = { openBundle, restoreClaudeCode, mergeDeep };
