'use strict';
// Turns chats, Claude Code sessions and artifacts into self-contained HTML pages (later printed to PDF).
const { Marked } = require('marked');

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Markdown renderer that never passes raw HTML through (transcripts are rendered as text, not pages).
const md = new Marked({ gfm: true, breaks: true });
md.use({
  renderer: {
    html(t) {
      return esc(typeof t === 'string' ? t : t.text);
    },
  },
});
const mdToHtml = (text) => {
  try {
    return md.parse(String(text ?? ''));
  } catch {
    return `<pre>${esc(text)}</pre>`;
  }
};

const clip = (s, n) => {
  s = typeof s === 'string' ? s : JSON.stringify(s, null, 2) ?? '';
  return s.length > n ? `${s.slice(0, n)}\n… [${(s.length - n).toLocaleString()} more characters in the raw data]` : s;
};

const fmtDate = (d) => {
  const t = d ? new Date(d) : null;
  return t && !isNaN(t) ? t.toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '';
};

const CSS = `
:root{--fg:#1d1d1f;--muted:#6e6e73;--line:#e5e5ea;--user:#f4f1ea;--asst:#ffffff;--code:#f6f8fa;--accent:#c96442}
*{box-sizing:border-box}body{margin:0;background:#fff;color:var(--fg);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{max-width:860px;margin:0 auto;padding:32px 24px 64px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 8px}.meta{color:var(--muted);font-size:12px;margin-bottom:24px}
.msg{border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin:12px 0;break-inside:auto}
.msg.user{background:var(--user)}.msg.assistant{background:var(--asst)}
.who{font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);margin-bottom:4px}
.who time{font-weight:400;text-transform:none;letter-spacing:0;margin-left:6px}
pre{background:var(--code);border:1px solid var(--line);border-radius:6px;padding:10px;overflow-x:auto;white-space:pre-wrap;word-break:break-word;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
code{font:12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--code);padding:1px 4px;border-radius:4px}pre code{background:none;padding:0}
.tool{border-left:3px solid var(--line);padding:4px 0 4px 10px;margin:8px 0;color:#3a3a3c}
.tool summary{cursor:pointer;font-size:12px;color:var(--muted)}
.tag{display:inline-block;font-size:11px;border:1px solid var(--line);border-radius:999px;padding:1px 8px;margin-right:4px;color:var(--muted)}
table{border-collapse:collapse}td,th{border:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}
a{color:var(--accent)}img{max-width:100%}
ul.index{padding-left:18px}ul.index li{margin:3px 0}
@media print{main{padding:0}.msg{border-color:#ddd}details.tool[open] summary~*{display:block}}
`;

function page(title, body, subtitle = '') {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(
    title
  )}</title><style>${CSS}</style></head><body><main><h1>${esc(title)}</h1>${
    subtitle ? `<div class="meta">${subtitle}</div>` : ''
  }${body}</main></body></html>`;
}

function msgBlock(role, time, inner) {
  return `<div class="msg ${role === 'user' ? 'user' : 'assistant'}"><div class="who">${
    role === 'user' ? 'You' : 'Claude'
  }<time>${esc(fmtDate(time))}</time></div>${inner}</div>`;
}

const toolBlock = (label, body) =>
  `<details class="tool"><summary>${esc(label)}</summary><pre>${esc(body)}</pre></details>`;

// ---------- claude.ai conversation (from the official data export) ----------
function renderClaudeAiConversation(conv) {
  const parts = [];
  for (const m of conv.chat_messages || []) {
    const role = m.sender === 'human' ? 'user' : 'assistant';
    let inner = '';
    const blocks = Array.isArray(m.content) && m.content.length ? m.content : [{ type: 'text', text: m.text }];
    for (const b of blocks) {
      if (b.type === 'text' && b.text) inner += mdToHtml(b.text);
      else if (b.type === 'tool_use') {
        const i = b.input || {};
        const label = b.name === 'artifacts' ? `Artifact: ${i.title || i.id || ''} (${i.command || 'create'})` : `Tool: ${b.name}`;
        inner += toolBlock(label, clip(i.content ?? i, 6000));
      } else if (b.type === 'tool_result') inner += toolBlock('Tool result', clip(b.content, 4000));
    }
    for (const a of m.attachments || [])
      inner += toolBlock(`Attachment: ${a.file_name || 'file'}`, clip(a.extracted_content || '', 8000));
    for (const f of m.files || []) inner += `<span class="tag">File: ${esc(f.file_name || f.file_uuid || '')}</span>`;
    if (inner) parts.push(msgBlock(role, m.created_at, inner));
  }
  const sub = `claude.ai chat · started ${esc(fmtDate(conv.created_at))} · ${(conv.chat_messages || []).length} messages`;
  return page(conv.name || 'Untitled chat', parts.join('\n'), sub);
}

// ---------- Claude Code session ----------
// compact: text only (tool calls reduced to their names), used for PDFs of very long sessions.
function renderCodeSession(session, { compact = false } = {}) {
  const parts = [];
  for (const m of session.messages) {
    let inner = '';
    const tools = [];
    for (const b of m.blocks) {
      if (b.type === 'text') inner += mdToHtml(compact ? clip(b.text, 6000) : b.text);
      else if (compact) b.type === 'tool_use' && tools.push(b.name);
      else if (b.type === 'tool_use') inner += toolBlock(`Tool: ${b.name}`, clip(b.input, 4000));
      else if (b.type === 'tool_result') inner += toolBlock('Tool result', clip(b.content, 3000));
    }
    if (tools.length) inner += `<p class="meta">Used tools: ${esc([...new Set(tools)].join(', '))}</p>`;
    if (inner) parts.push(msgBlock(m.role, m.time, inner));
  }
  const sub = [
    'Claude Code session',
    session.cwd && `folder <code>${esc(session.cwd)}</code>`,
    session.gitBranch && `branch ${esc(session.gitBranch)}`,
    session.start && `${esc(fmtDate(session.start))} → ${esc(fmtDate(session.end))}`,
    `id ${esc(session.sessionId)}`,
    compact && 'print version: tool details omitted, see the HTML file for everything',
  ]
    .filter(Boolean)
    .join(' · ');
  return page(session.title, parts.join('\n'), sub);
}

// ---------- artifacts ----------
function renderArtifact(a) {
  const type = a.type || '';
  const content = a.content || '';
  if (type === 'text/html' || /^\s*<(!doctype|html)/i.test(content)) {
    return /<html[\s>]/i.test(content) ? content : `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(a.title)}</title></head><body>${content}</body></html>`;
  }
  if (type === 'image/svg+xml' || /^\s*<svg[\s>]/i.test(content))
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(a.title)}</title><style>body{margin:24px}svg{max-width:100%;height:auto}</style></head><body>${content}</body></html>`;
  if (type === 'text/markdown') return page(a.title, mdToHtml(content), 'Artifact (Markdown)');
  const label = type.includes('react') ? 'React component' : type.includes('mermaid') ? 'Mermaid diagram' : `Code${a.language ? ` (${esc(a.language)})` : ''}`;
  return page(a.title, `<pre>${esc(content)}</pre>`, `Artifact · ${label} · source kept next to this file`);
}

function artifactExt(a) {
  const t = a.type || '';
  if (t === 'text/html' || /^\s*<(!doctype|html)/i.test(a.content || '')) return '.html';
  if (t === 'image/svg+xml') return '.svg';
  if (t === 'text/markdown') return '.md';
  if (t.includes('react')) return '.jsx';
  if (t.includes('mermaid')) return '.mmd';
  const lang = { python: '.py', javascript: '.js', typescript: '.ts', bash: '.sh', sql: '.sql', json: '.json', css: '.css', java: '.java', go: '.go', rust: '.rs' };
  return lang[(a.language || '').toLowerCase()] || '.txt';
}

// Plain-text version used for the "upload to new account" knowledge files.
function plainTranscript(title, date, messages) {
  const lines = [`\n\n=== ${title} (${date}) ===`];
  for (const m of messages) if (m.text.trim()) lines.push(`\n[${m.role === 'user' ? 'Me' : 'Claude'}]\n${m.text.trim()}`);
  return lines.join('\n');
}

module.exports = { esc, mdToHtml, page, renderClaudeAiConversation, renderCodeSession, renderArtifact, artifactExt, plainTranscript, fmtDate, clip };
