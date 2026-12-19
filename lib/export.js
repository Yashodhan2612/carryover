'use strict';
// Builds the migration bundle: one folder (zipped at the end) holding everything from the old account.
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const extractZip = require('extract-zip');
const U = require('./util');
const R = require('./render');

const FORMAT = 'carryover/1';
const BUNDLE_DIR = 'Claude Migration';

// What we copy from ~/.claude. Allow-list on purpose: credentials, caches and runtime state stay behind.
const CODE_ALLOW = [
  'projects', 'skills', 'agents', 'commands', 'output-styles', 'hooks', 'plans', 'todos',
  'CLAUDE.md', 'keybindings.json', 'history.jsonl', 'launch.json', 'statusline.sh',
  'settings.json', 'settings.local.json',
  'plugins/installed_plugins.json', 'plugins/known_marketplaces.json', 'plugins/blocklist.json',
];
const REDACT_JSON = new Set(['settings.json', 'settings.local.json']);
const PROJECT_FILES = ['CLAUDE.md', 'CLAUDE.local.md', '.mcp.json', '.claude'];
const PDF_MAX_HTML = 4 * 1024 * 1024;
const UPLOAD_PART_CHARS = 350_000;

// ---------- scanning ----------
async function listSessionFiles(claudeHome) {
  const root = path.join(claudeHome, 'projects');
  const out = [];
  const dirs = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const files = await fsp.readdir(path.join(root, d.name)).catch(() => []);
    for (const f of files) if (f.endsWith('.jsonl')) out.push({ projectDir: d.name, file: path.join(root, d.name, f) });
  }
  return out;
}

async function listMemoryFiles(claudeHome) {
  const out = [];
  const root = path.join(claudeHome, 'projects');
  const dirs = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const mdir = path.join(root, d.name, 'memory');
    for await (const f of U.walk(mdir)) if (f.endsWith('.md')) out.push({ projectDir: d.name, file: f });
  }
  return out;
}

async function scan(loc = U.defaultLocations()) {
  const present = await U.exists(loc.claudeHome);
  if (!present) return { present, loc };
  const sessions = await listSessionFiles(loc.claudeHome);
  const memories = await listMemoryFiles(loc.claudeHome);
  const projects = new Set(sessions.map((s) => s.projectDir));
  const skills = (await fsp.readdir(path.join(loc.claudeHome, 'skills')).catch(() => [])).length;
  const size = await U.dirSize(path.join(loc.claudeHome, 'projects'));
  return {
    present,
    loc,
    sessions: sessions.length,
    projects: projects.size,
    memories: memories.filter((m) => path.basename(m.file) !== 'MEMORY.md').length,
    skills,
    size,
    sizeLabel: U.fmtBytes(size),
    hasGlobalClaudeMd: await U.exists(path.join(loc.claudeHome, 'CLAUDE.md')),
    hasDesktopConfig: await U.exists(loc.desktopConfig),
  };
}

// ---------- Claude Code session parsing ----------
function cleanUserText(t) {
  return String(t || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<local-command-(stdout|stderr|caveat)>[\s\S]*?<\/local-command-\1>/g, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, '')
    .replace(/<command-name>([\s\S]*?)<\/command-name>/g, '$1')
    .replace(/<command-args>([\s\S]*?)<\/command-args>/g, ' $1')
    .replace(/^Caveat: The messages below.*$/gm, '')
    .trim();
}

async function parseSession(file) {
  const s = { sessionId: path.basename(file, '.jsonl'), cwd: '', gitBranch: '', summary: '', customTitle: '', start: null, end: null, messages: [], firstPrompt: '' };
  const writes = new Map();
  const artifactRefs = [];
  for await (const e of U.readJsonLines(file)) {
    if (e.type === 'summary' && e.summary) { s.summary = e.summary; continue; }
    if ((e.type === 'custom-title' || e.type === 'ai-title') && (e.customTitle || e.title)) { s.customTitle = e.customTitle || e.title; continue; }
    if ((e.type !== 'user' && e.type !== 'assistant') || e.isSidechain || e.isMeta || !e.message) continue;
    s.cwd ||= e.cwd || '';
    s.gitBranch ||= e.gitBranch || '';
    s.start ||= e.timestamp;
    s.end = e.timestamp || s.end;
    const raw = typeof e.message.content === 'string' ? [{ type: 'text', text: e.message.content }] : e.message.content || [];
    const blocks = [];
    for (const b of raw) {
      if (b.type === 'text') {
        const t = e.type === 'user' ? cleanUserText(b.text) : (b.text || '').trim();
        if (t) blocks.push({ type: 'text', text: t });
      } else if (b.type === 'tool_use') {
        blocks.push({ type: 'tool_use', name: b.name, input: b.input });
        const i = b.input || {};
        if (b.name === 'Write' && i.file_path && typeof i.content === 'string') writes.set(i.file_path, i.content);
        if (/artifact/i.test(b.name || '')) {
          if (typeof i.content === 'string' && i.content.length > 20) artifactRefs.push({ title: i.title || 'Artifact', content: i.content });
          if (i.file_path) artifactRefs.push({ title: i.title || path.basename(i.file_path, path.extname(i.file_path)), path: i.file_path });
          for (const f of i.files || []) if (f && f.as === 'index.html' && f.path) artifactRefs.push({ title: i.title || path.basename(path.dirname(f.path)), path: f.path });
        }
      } else if (b.type === 'tool_result') {
        const c = Array.isArray(b.content) ? b.content.map((x) => x.text || (x.type === 'image' ? '[image]' : '')).join('\n') : b.content;
        blocks.push({ type: 'tool_result', content: c ?? '' });
      }
    }
    if (!blocks.length) continue;
    // A user turn made only of tool results belongs visually to Claude's turn.
    const role = e.type === 'user' && blocks.every((b) => b.type === 'tool_result') ? 'assistant' : e.type;
    const last = s.messages[s.messages.length - 1];
    if (last && last.role === role) last.blocks.push(...blocks);
    else s.messages.push({ role, time: e.timestamp, blocks });
    if (role === 'user' && !s.firstPrompt) s.firstPrompt = (blocks.find((b) => b.type === 'text') || {}).text || '';
  }
  const firstLine = (s.firstPrompt.split('\n').find((l) => l.trim()) || '').trim();
  s.title = s.customTitle || s.summary || (firstLine ? firstLine.slice(0, 90) : `Session ${s.sessionId.slice(0, 8)}`);

  // Resolve artifacts published from this session: prefer the file on disk, else the last Write of it.
  s.artifacts = [];
  for (const a of artifactRefs) {
    if (a.content) s.artifacts.push({ title: a.title, type: 'text/html', content: a.content, origin: s.sessionId });
    else {
      const disk = await fsp.readFile(a.path, 'utf8').catch(() => null);
      const content = disk ?? writes.get(a.path);
      if (content) s.artifacts.push({ title: a.title, type: /\.svg$/i.test(a.path) ? 'image/svg+xml' : /\.md$/i.test(a.path) ? 'text/markdown' : 'text/html', content, origin: s.sessionId, sourcePath: a.path });
    }
  }
  return s;
}

const textOf = (m) => m.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n');

// ---------- memory files ----------
function parseMemory(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { name: '', description: '', type: '', body: text.trim() };
  const fm = m[1];
  const get = (k) => ((fm.match(new RegExp(`^\\s*${k}:\\s*(.*)$`, 'm')) || [])[1] || '').trim().replace(/^["']|["']$/g, '');
  return { name: get('name'), description: get('description'), type: get('type'), body: m[2].trim() };
}

// ---------- claude.ai export ----------
async function findFile(root, re) {
  for await (const f of U.walk(root)) if (re.test(path.basename(f))) return f;
  return null;
}

function claudeAiArtifacts(conv) {
  const byId = new Map();
  const apply = (id, patch) => byId.set(id, { ...(byId.get(id) || {}), ...patch });
  for (const m of conv.chat_messages || []) {
    for (const b of m.content || []) {
      if (b.type !== 'tool_use' || b.name !== 'artifacts' || !b.input) continue;
      const i = b.input;
      const id = i.id || i.title || 'artifact';
      const prev = byId.get(id) || {};
      if (i.command === 'update' && prev.content && typeof i.old_str === 'string') apply(id, { content: prev.content.replace(i.old_str, i.new_str ?? '') });
      else if (typeof i.content === 'string') apply(id, { content: i.content });
      apply(id, { title: i.title || prev.title || id, type: i.type || prev.type, language: i.language || prev.language });
    }
    // Older exports embed artifacts inline in the message text.
    const re = /<antArtifact\b([^>]*)>([\s\S]*?)<\/antArtifact>/g;
    let mm;
    while ((mm = re.exec(m.text || ''))) {
      const attr = (k) => ((mm[1].match(new RegExp(`${k}="([^"]*)"`)) || [])[1] || '');
      apply(attr('identifier') || attr('title'), { title: attr('title') || 'Artifact', type: attr('type'), language: attr('language'), content: mm[2] });
    }
  }
  return [...byId.values()].filter((a) => a.content).map((a) => ({ ...a, origin: conv.uuid, chat: conv.name }));
}

function convPlainMessages(conv) {
  return (conv.chat_messages || []).map((m) => ({
    role: m.sender === 'human' ? 'user' : 'assistant',
    text: Array.isArray(m.content) && m.content.length ? m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n') : m.text || '',
  }));
}

function collectStrings(v, out = [], depth = 0) {
  if (depth > 6) return out;
  if (typeof v === 'string' && v.trim().length > 15) out.push(v.trim());
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out, depth + 1));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (!/uuid|_at$|^id$|account/i.test(k)) collectStrings(x, out, depth + 1);
  return out;
}

// ---------- helpers ----------
function partsWriter(dir, prefix, header) {
  let buf = '';
  let n = 0;
  const files = [];
  const flush = async () => {
    if (!buf) return;
    n++;
    const f = path.join(dir, `${prefix}-part-${String(n).padStart(2, '0')}.md`);
    await U.writeText(f, `${header}\n${buf}`);
    files.push(f);
    buf = '';
  };
  return {
    async add(text) {
      if (buf.length + text.length > UPLOAD_PART_CHARS) await flush();
      buf += text.length > UPLOAD_PART_CHARS ? text.slice(0, UPLOAD_PART_CHARS) : text;
    },
    async done() {
      await flush();
      return files;
    },
  };
}

const rel = (root, p) => path.relative(root, p).split(path.sep).map(encodeURIComponent).join('/');
const dateOf = (d) => (d ? String(d).slice(0, 10) : 'undated');

async function zipFolder(dir, outZip, onProgress) {
  const { ZipArchive } = require('archiver');
  await U.ensureDir(path.dirname(outZip));
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outZip);
    const archive = new ZipArchive({ zlib: { level: 6 } });
    output.on('close', resolve);
    archive.on('error', reject);
    archive.on('warning', (e) => (e.code === 'ENOENT' ? null : reject(e)));
    archive.on('progress', (p) => p && p.fs && p.fs.totalBytes && onProgress(p.fs.processedBytes / p.fs.totalBytes));
    archive.pipe(output);
    archive.directory(dir, path.basename(dir));
    archive.finalize();
  });
}

// ---------- main ----------
async function exportBundle(opts, hooks = {}) {
  const loc = opts.loc || U.defaultLocations();
  const progress = hooks.progress || (() => {});
  const renderPdf = hooks.renderPdf;
  const say = (phase, msg, pct) => progress({ phase, msg, pct });
  const warnings = [];
  const redactedPaths = [];
  const counts = { sessions: 0, projects: 0, memories: 0, chats: 0, claudeAiProjects: 0, artifacts: 0, pdfs: 0, skills: 0 };

  const staging = await fsp.mkdtemp(path.join(opts.tempDir || os.tmpdir(), 'carryover-'));
  const root = path.join(staging, BUNDLE_DIR);
  const pdfQueue = [];
  const taken = new Set();
  const index = { chats: [], sessions: [], artifacts: [], projects: [], claudeAiProjects: [], memories: [] };

  // printHtml: optional lighter page used for the PDF when the full page is too big to print.
  const addHtml = async (file, html, { pdf = true, js = false, printHtml = null } = {}) => {
    file = U.uniquePath(file, taken);
    await U.writeText(file, html);
    if (pdf && renderPdf) {
      let src = file;
      if (Buffer.byteLength(html) > PDF_MAX_HTML && printHtml) {
        const alt = printHtml();
        src = file.replace(/\.html$/, '.print.html');
        await U.writeText(src, alt);
        html = alt;
      }
      if (Buffer.byteLength(html) > PDF_MAX_HTML * 2) warnings.push(`Skipped PDF for very large page (HTML kept): ${path.relative(root, file)}`);
      else pdfQueue.push({ html: src, pdf: file.replace(/\.html$/, '.pdf'), js, cleanup: src !== file });
    }
    return file;
  };

  try {
    // 1. Claude Code home (settings, skills, agents, commands, transcripts, memory)
    const codeHome = path.join(root, 'claude-code', 'home');
    const haveCode = await U.exists(loc.claudeHome);
    if (haveCode) {
      say('code', 'Copying Claude Code settings, skills, memory and sessions…', 0.02);
      const allow = [...CODE_ALLOW, ...(opts.includeFileHistory ? ['file-history'] : [])];
      for (const item of allow) {
        const src = path.join(loc.claudeHome, item);
        if (!(await U.exists(src))) continue;
        const dest = path.join(codeHome, item);
        if (REDACT_JSON.has(item) && opts.redactSecrets !== false) {
          const j = await U.readJson(src);
          if (j) {
            const found = [];
            await U.writeJson(dest, U.redact(j, found));
            found.forEach((f) => redactedPaths.push(`~/.claude/${item}: ${f}`));
            continue;
          }
        }
        await U.copyTree(src, dest);
      }
      counts.skills = (await fsp.readdir(path.join(loc.claudeHome, 'skills')).catch(() => [])).length;
    } else warnings.push(`No Claude Code data found at ${loc.claudeHome}`);

    // 2. Sessions -> readable transcripts
    const sessionFiles = haveCode ? await listSessionFiles(loc.claudeHome) : [];
    const projects = new Map(); // projectDir -> info
    const codeUpload = partsWriter(path.join(root, 'upload-to-new-account'), 'claude-code-history', '# Claude Code history from my previous account (text only, tools removed)\n');
    const artifacts = new Map();
    const addArtifact = (a, source) => {
      const key = `${source}|${a.title}|${a.sourcePath || ''}`;
      artifacts.set(key, { ...a, source });
    };
    for (let i = 0; i < sessionFiles.length; i++) {
      const { projectDir, file } = sessionFiles[i];
      say('code', `Reading Claude Code session ${i + 1} of ${sessionFiles.length}`, 0.05 + 0.25 * (i / Math.max(1, sessionFiles.length)));
      let s;
      try {
        s = await parseSession(file);
      } catch (e) {
        warnings.push(`Could not read session ${path.basename(file)}: ${e.message}`);
        continue;
      }
      if (!s.messages.length) continue;
      counts.sessions++;
      const p = projects.get(projectDir) || { projectDir, cwd: s.cwd, sessions: [], memories: [] };
      p.cwd ||= s.cwd;
      projects.set(projectDir, p);
      const label = U.safeName(p.cwd ? path.basename(p.cwd) || p.cwd : projectDir, 50);
      const out = await addHtml(path.join(root, 'transcripts', 'claude-code', label, `${dateOf(s.start)} ${U.safeName(s.title)}.html`), R.renderCodeSession(s), { pdf: opts.makePdfs !== false, printHtml: () => R.renderCodeSession(s, { compact: true }) });
      const meta = { title: s.title, start: s.start, end: s.end, sessionId: s.sessionId, file: out, turns: s.messages.length };
      p.sessions.push(meta);
      index.sessions.push({ ...meta, project: label });
      s.artifacts.forEach((a) => addArtifact(a, 'claude-code'));
      await codeUpload.add(R.plainTranscript(`${label} / ${s.title}`, dateOf(s.start), s.messages.map((m) => ({ role: m.role, text: textOf(m) }))));
    }
    counts.projects = projects.size;

    // 3. Memory files (for the context dossier; the files themselves were copied in step 1)
    const memories = haveCode ? await listMemoryFiles(loc.claudeHome) : [];
    for (const m of memories) {
      if (path.basename(m.file) === 'MEMORY.md') continue;
      const parsed = parseMemory(await fsp.readFile(m.file, 'utf8').catch(() => ''));
      const p = projects.get(m.projectDir) || { projectDir: m.projectDir, cwd: '', sessions: [], memories: [] };
      projects.set(m.projectDir, p);
      p.memories.push(parsed);
      index.memories.push({ ...parsed, projectDir: m.projectDir });
      counts.memories++;
    }

    // 4. Per-project config living inside the project folders (CLAUDE.md, .claude/, .mcp.json)
    say('code', 'Collecting project instructions (CLAUDE.md, .claude folders)…', 0.32);
    for (const p of projects.values()) {
      if (!p.cwd || !(await U.exists(p.cwd)) || path.resolve(p.cwd) === path.resolve(loc.homeDir)) continue;
      const dest = path.join(root, 'claude-code', 'project-files', p.projectDir);
      let n = 0;
      for (const item of PROJECT_FILES) {
        const src = path.join(p.cwd, item);
        if (!(await U.exists(src))) continue;
        if (item === '.mcp.json') {
          const j = await U.readJson(src);
          if (j) {
            const found = [];
            await U.writeJson(path.join(dest, item), opts.redactSecrets === false ? j : U.redact(j, found));
            found.forEach((f) => redactedPaths.push(`${p.cwd}/.mcp.json: ${f}`));
            n++;
          }
          continue;
        }
        n += await U.copyTree(src, path.join(dest, item), (r) => !/^(worktrees|cache|tmp)([\\/]|$)/.test(r) && fs.statSync(path.join(src, r)).size < 5 * 1024 * 1024);
      }
      if (n) p.projectFiles = path.relative(root, dest);
    }

    // 5. MCP server configs (redacted)
    if (opts.includeMcp !== false) {
      const cj = await U.readJson(loc.claudeJson);
      if (cj) {
        const keep = { mcpServers: cj.mcpServers || {}, projects: {} };
        for (const [k, v] of Object.entries(cj.projects || {})) if (v && v.mcpServers && Object.keys(v.mcpServers).length) keep.projects[k] = { mcpServers: v.mcpServers };
        const found = [];
        await U.writeJson(path.join(root, 'claude-code', 'mcp', 'claude.json.mcp.json'), opts.redactSecrets === false ? keep : U.redact(keep, found));
        found.forEach((f) => redactedPaths.push(`~/.claude.json: ${f}`));
      }
      const dc = await U.readJson(loc.desktopConfig);
      if (dc) {
        const found = [];
        await U.writeJson(path.join(root, 'claude-desktop', 'claude_desktop_config.json'), opts.redactSecrets === false ? dc : U.redact(dc, found));
        found.forEach((f) => redactedPaths.push(`claude_desktop_config.json: ${f}`));
      }
    }

    // 6. claude.ai official data export (chats, projects, memory)
    let profile = null;
    let claudeAiMemory = [];
    const chatUpload = partsWriter(path.join(root, 'upload-to-new-account'), 'chat-history', '# claude.ai chat history from my previous account\n');
    if (opts.claudeAiExport) {
      say('chats', 'Unpacking claude.ai data export…', 0.36);
      const raw = path.join(root, 'claude-ai', 'raw-export');
      if (/\.zip$/i.test(opts.claudeAiExport)) await extractZip(opts.claudeAiExport, { dir: path.resolve(raw) });
      else await U.copyTree(opts.claudeAiExport, raw);

      const users = await U.readJson(await findFile(raw, /^users\.json$/i), []);
      profile = Array.isArray(users) ? users[0] : users;

      const conversations = await U.readJson(await findFile(raw, /^conversations\.json$/i), []);
      if (!conversations.length) warnings.push('The claude.ai export had no conversations.json (or it was empty).');
      for (let i = 0; i < conversations.length; i++) {
        const c = conversations[i];
        say('chats', `Rendering chat ${i + 1} of ${conversations.length}`, 0.38 + 0.2 * (i / Math.max(1, conversations.length)));
        if (!(c.chat_messages || []).length) continue;
        counts.chats++;
        const out = await addHtml(path.join(root, 'claude-ai', 'chats', `${dateOf(c.created_at)} ${U.safeName(c.name || 'Untitled chat')}.html`), R.renderClaudeAiConversation(c), { pdf: opts.makePdfs !== false });
        index.chats.push({ title: c.name || 'Untitled chat', date: c.created_at, file: out, messages: c.chat_messages.length });
        claudeAiArtifacts(c).forEach((a) => addArtifact(a, 'claude-ai'));
        await chatUpload.add(R.plainTranscript(c.name || 'Untitled chat', dateOf(c.created_at), convPlainMessages(c)));
      }

      const cprojects = await U.readJson(await findFile(raw, /^projects\.json$/i), []);
      for (const p of cprojects || []) {
        const dir = path.join(root, 'claude-ai', 'projects', U.safeName(p.name || 'Project'));
        await U.writeText(path.join(dir, 'INSTRUCTIONS.md'), p.prompt_template || '');
        await U.writeText(path.join(dir, 'ABOUT.md'), `# ${p.name}\n\n${p.description || ''}\n`);
        const docs = [];
        for (const d of p.docs || []) {
          const f = U.uniquePath(path.join(dir, 'knowledge', U.safeName(d.filename || 'document.md', 120)), taken);
          await U.writeText(f, d.content || '');
          docs.push(path.basename(f));
        }
        counts.claudeAiProjects++;
        index.claudeAiProjects.push({ name: p.name, description: p.description || '', instructions: p.prompt_template || '', docs, dir: path.relative(root, dir) });
      }

      const memFile = await findFile(raw, /memor/i);
      if (memFile) {
        const mj = await U.readJson(memFile);
        claudeAiMemory = mj ? collectStrings(mj) : [(await fsp.readFile(memFile, 'utf8').catch(() => '')).trim()].filter(Boolean);
      }
    }

    // 7. Extra artifacts the user saved locally (e.g. downloaded HTML files, or PDFs already made)
    if (opts.extraArtifactsDir) {
      for await (const f of U.walk(opts.extraArtifactsDir)) {
        const ext = path.extname(f).toLowerCase();
        if (ext === '.pdf') {
          // Already a PDF: copy as-is, keeping its subfolder (Docs/, Slides/ ...).
          const rel = path.relative(opts.extraArtifactsDir, f);
          const dest = U.uniquePath(path.join(root, 'artifacts', 'added', path.dirname(rel), U.safeName(path.basename(f, ext))) + '.pdf', taken);
          await U.ensureDir(path.dirname(dest));
          await fsp.copyFile(f, dest);
          index.artifacts.push({ title: path.basename(f, ext), source: 'added', file: dest, chat: '' });
          counts.artifacts++;
          continue;
        }
        if (ext === '.md' && /^index\.md$/i.test(path.basename(f))) continue;
        if (!['.html', '.htm', '.svg', '.md'].includes(ext)) continue;
        const content = await fsp.readFile(f, 'utf8').catch(() => null);
        if (content) addArtifact({ title: path.basename(f, ext), type: ext === '.svg' ? 'image/svg+xml' : ext === '.md' ? 'text/markdown' : 'text/html', content, sourcePath: f }, 'added');
      }
    }

    // 8. Artifacts -> source file + PDF
    say('artifacts', `Saving ${artifacts.size} artifacts…`, 0.6);
    for (const a of artifacts.values()) {
      const base = path.join(root, 'artifacts', a.source, U.safeName(a.title));
      const ext = R.artifactExt(a);
      const src = U.uniquePath(base + ext, taken);
      await U.writeText(src, a.content);
      const view = ext === '.html' ? src : await addHtml(src.replace(/\.[^.]+$/, '') + '.view.html', R.renderArtifact(a), { pdf: false });
      if (renderPdf) pdfQueue.push({ html: view, pdf: src.replace(/\.[^.]+$/, '') + '.pdf', js: true });
      index.artifacts.push({ title: a.title, source: a.source, file: src, chat: a.chat || '' });
      counts.artifacts++;
    }

    const uploadFiles = [...(await chatUpload.done()), ...(await codeUpload.done())];

    // 9. Context dossier + memory import text + index page
    say('context', 'Writing context dossier…', 0.63);
    const globalClaudeMd = await fsp.readFile(path.join(loc.claudeHome, 'CLAUDE.md'), 'utf8').catch(() => '');
    const settings = await U.readJson(path.join(loc.claudeHome, 'settings.json'), {});
    const styleMemories = index.memories.filter((m) => /user|feedback/i.test(m.type));
    const factMemories = index.memories.filter((m) => !/user|feedback/i.test(m.type));
    const projList = [...projects.values()].filter((p) => p.sessions.length || p.memories.length);
    projList.forEach((p) => p.sessions.sort((a, b) => String(a.start).localeCompare(String(b.start))));
    index.projects = projList.map((p) => ({ cwd: p.cwd, projectDir: p.projectDir, sessions: p.sessions.length, projectFiles: p.projectFiles || null, first: p.sessions[0]?.start, last: p.sessions.at(-1)?.end }));

    const L = [];
    L.push(`# My Claude context (migrated)`, '', `Exported ${new Date().toISOString().slice(0, 10)} from ${os.platform()} by Carryover.${profile?.full_name ? ` Owner: ${profile.full_name}.` : ''}`, '');
    L.push('## How I like to work', '');
    if (styleMemories.length) styleMemories.forEach((m) => L.push(`- **${m.name || m.description}**: ${m.body.replace(/\s*\n\s*/g, ' ').slice(0, 600)}`));
    else L.push('- (no saved preferences found in Claude Code memory)');
    if (claudeAiMemory.length) L.push('', '### What claude.ai remembered about me', '', ...claudeAiMemory.map((s) => `- ${s.replace(/\s*\n\s*/g, ' ').slice(0, 800)}`));
    if (globalClaudeMd.trim()) L.push('', '### My global CLAUDE.md', '', '```markdown', globalClaudeMd.trim(), '```');
    if (settings && (settings.model || settings.outputStyle || settings.permissions?.defaultMode))
      L.push('', `Settings: model=${settings.model || 'default'}, output style=${settings.outputStyle || 'default'}, permission mode=${settings.permissions?.defaultMode || 'default'}.`);
    L.push('', '## Projects', '');
    for (const p of index.claudeAiProjects) {
      L.push(`### claude.ai project: ${p.name}`, p.description && `${p.description}`, p.instructions && `Instructions: ${p.instructions.replace(/\s*\n\s*/g, ' ').slice(0, 700)}`, p.docs.length ? `Knowledge files: ${p.docs.join(', ')}` : '', '');
    }
    for (const p of projList) {
      L.push(`### Claude Code: ${p.cwd || p.projectDir}`, `${p.sessions.length} sessions${p.sessions.length ? `, ${dateOf(p.sessions[0].start)} → ${dateOf(p.sessions.at(-1).end)}` : ''}.`);
      p.memories.forEach((m) => L.push(`- Memory (${m.type || 'note'}) **${m.name}**: ${m.body.replace(/\s*\n\s*/g, ' ').slice(0, 400)}`));
      p.sessions.slice(-15).forEach((s) => L.push(`- ${dateOf(s.start)}: ${s.title}`));
      L.push('');
    }
    if (factMemories.length) L.push('## Other saved facts', '', ...factMemories.map((m) => `- **${m.name}** (${m.type || 'note'}): ${m.body.replace(/\s*\n\s*/g, ' ').slice(0, 400)}`), '');
    if (index.chats.length) {
      L.push('## claude.ai chats', '');
      index.chats.sort((a, b) => String(b.date).localeCompare(String(a.date))).forEach((c) => L.push(`- ${dateOf(c.date)} — ${c.title} (${c.messages} messages)`));
      L.push('');
    }
    if (index.artifacts.length) L.push('## Artifacts', '', ...index.artifacts.map((a) => `- ${a.title} (${a.source}${a.chat ? `, from "${a.chat}"` : ''})`), '');
    const contextMd = L.filter((x) => x !== undefined && x !== null && x !== false).join('\n');
    await U.writeText(path.join(root, 'CONTEXT.md'), contextMd);

    const memImport = [
      'Here is context carried over from my previous Claude account. Please remember it about me and use it in future conversations.',
      '',
      'How I like to work:',
      ...styleMemories.map((m) => `- ${m.body.replace(/\s*\n\s*/g, ' ').slice(0, 500)}`),
      ...claudeAiMemory.slice(0, 40).map((s) => `- ${s.replace(/\s*\n\s*/g, ' ').slice(0, 500)}`),
      '',
      'Things I work on:',
      ...index.claudeAiProjects.map((p) => `- ${p.name}${p.description ? `: ${p.description.slice(0, 200)}` : ''}`),
      ...projList.filter((p) => p.cwd).map((p) => `- ${path.basename(p.cwd) || p.cwd} (${p.sessions.length} coding sessions; latest: ${p.sessions.at(-1)?.title || 'n/a'})`),
      ...factMemories.slice(0, 30).map((m) => `- ${m.name}: ${m.body.replace(/\s*\n\s*/g, ' ').slice(0, 300)}`),
    ].join('\n').slice(0, 12000);
    await U.writeText(path.join(root, 'MEMORY_IMPORT.txt'), memImport);

    await U.writeText(
      path.join(root, 'START_HERE_CLAUDE_CODE_PROMPT.md'),
      `Read CONTEXT.md in this folder. It is everything from my previous Claude account: how I like to work, my projects and their history.\nSave the "How I like to work" items as feedback/user memories, and for each project I open later, use its section as background.\nFull transcripts are in transcripts/ and claude.ai chats in claude-ai/chats/ if you need detail.\n`
    );

    // 10. Manifest
    const manifest = {
      format: FORMAT,
      createdAt: new Date().toISOString(),
      appVersion: opts.appVersion || 'dev',
      source: { platform: process.platform, homeDir: loc.homeDir, claudeHome: loc.claudeHome, name: profile?.full_name || '' },
      counts,
      projects: index.projects,
      claudeAiProjects: index.claudeAiProjects.map(({ name, description, dir, docs }) => ({ name, description, dir, docs })),
      uploadFiles: uploadFiles.map((f) => path.relative(root, f)),
      redactedPaths,
      options: { makePdfs: opts.makePdfs !== false, includeMcp: opts.includeMcp !== false, includeFileHistory: !!opts.includeFileHistory, redactSecrets: opts.redactSecrets !== false },
    };

    // 11. PDFs
    for (let i = 0; i < pdfQueue.length; i++) {
      const q = pdfQueue[i];
      say('pdf', `Making PDF ${i + 1} of ${pdfQueue.length}: ${path.basename(q.pdf)}`, 0.65 + 0.25 * (i / Math.max(1, pdfQueue.length)));
      try {
        await renderPdf(q.html, q.pdf, { js: q.js });
        counts.pdfs++;
        if (q.cleanup) await fsp.rm(q.html, { force: true });
      } catch (e) {
        warnings.push(`PDF failed for ${path.relative(root, q.html)}: ${e.message}`);
      }
    }

    manifest.counts = counts;
    manifest.warnings = warnings;
    await U.writeJson(path.join(root, 'manifest.json'), manifest);
    await U.writeText(path.join(root, 'START_HERE.html'), indexPage(root, manifest, index, uploadFiles));

    // 12. Zip
    say('zip', 'Compressing into one zip…', 0.9);
    await zipFolder(root, opts.outZip, (f) => say('zip', `Compressing… ${Math.round(f * 100)}%`, 0.9 + 0.1 * f));
    const size = (await fsp.stat(opts.outZip)).size;
    say('done', 'Done', 1);
    return { outZip: opts.outZip, size, sizeLabel: U.fmtBytes(size), counts, warnings, redactedPaths };
  } finally {
    if (!opts.keepStaging) await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

function indexPage(root, manifest, index, uploadFiles) {
  const e = R.esc;
  const link = (f, t) => `<a href="${rel(root, f)}">${e(t)}</a>`;
  const pdfLink = (f) => {
    const p = f.replace(/\.html$/, '.pdf');
    return fs.existsSync(p) ? ` · <a href="${rel(root, p)}">PDF</a>` : '';
  };
  const c = manifest.counts;
  let b = `<p>Everything from the old account, in one place. Open files from this page, or follow the Carryover app's import steps.</p>
<p><span class="tag">${c.chats} claude.ai chats</span><span class="tag">${c.sessions} Claude Code sessions</span><span class="tag">${c.projects} code projects</span><span class="tag">${c.claudeAiProjects} claude.ai projects</span><span class="tag">${c.artifacts} artifacts</span><span class="tag">${c.memories} memories</span><span class="tag">${c.pdfs} PDFs</span></p>
<h2>Start here</h2><ul class="index"><li><a href="CONTEXT.md">CONTEXT.md</a> — who you are, how you work, every project</li><li><a href="MEMORY_IMPORT.txt">MEMORY_IMPORT.txt</a> — paste into the new account's memory</li><li><a href="START_HERE_CLAUDE_CODE_PROMPT.md">START_HERE_CLAUDE_CODE_PROMPT.md</a> — first prompt for Claude Code on the new account</li>${uploadFiles
    .map((f) => `<li>${link(f, path.basename(f))} — upload to a claude.ai project as knowledge</li>`)
    .join('')}</ul>`;
  if (index.claudeAiProjects.length) b += `<h2>claude.ai projects</h2><ul class="index">${index.claudeAiProjects.map((p) => `<li><a href="${rel(root, path.join(root, p.dir))}/INSTRUCTIONS.md">${e(p.name)}</a> — ${p.docs.length} knowledge files</li>`).join('')}</ul>`;
  if (index.chats.length) b += `<h2>claude.ai chats</h2><ul class="index">${index.chats.map((x) => `<li>${R.fmtDate(x.date).slice(0, 10)} — ${link(x.file, x.title)}${pdfLink(x.file)}</li>`).join('')}</ul>`;
  if (index.sessions.length) {
    const groups = {};
    index.sessions.forEach((s) => (groups[s.project] ||= []).push(s));
    b += `<h2>Claude Code sessions</h2>`;
    for (const [proj, list] of Object.entries(groups))
      b += `<h3>${e(proj)}</h3><ul class="index">${list.sort((a, b2) => String(b2.start).localeCompare(String(a.start))).map((s) => `<li>${R.fmtDate(s.start).slice(0, 10)} — ${link(s.file, s.title)}${pdfLink(s.file)}</li>`).join('')}</ul>`;
  }
  if (index.artifacts.length)
    b += `<h2>Artifacts</h2><ul class="index">${index.artifacts
      .map((a) => {
        const pdf = a.file.replace(/\.[^.]+$/, '') + '.pdf';
        return `<li>${link(a.file, a.title)}${pdf !== a.file && fs.existsSync(pdf) ? ` · <a href="${rel(root, pdf)}">PDF</a>` : ''} <span class="tag">${e(a.source)}</span></li>`;
      })
      .join('')}</ul>`;
  return R.page('Claude migration archive', b, `Created ${e(manifest.createdAt.slice(0, 10))}${manifest.source.name ? ` for ${e(manifest.source.name)}` : ''}`);
}

module.exports = { scan, exportBundle, parseSession, parseMemory, claudeAiArtifacts, BUNDLE_DIR, FORMAT };
