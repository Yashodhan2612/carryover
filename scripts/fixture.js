'use strict';
// Builds a fake "old computer" (Claude Code data + claude.ai export zip) and an empty "new computer" for tests.
const fs = require('fs');
const path = require('path');
const U = require('../lib/util');

async function makeFixture(tmp) {
  const oldHome = path.join(tmp, 'old-home');
  const newHome = path.join(tmp, 'new-home');
  const oldLoc = { homeDir: oldHome, claudeHome: path.join(oldHome, '.claude'), claudeJson: path.join(oldHome, '.claude.json'), desktopConfig: path.join(oldHome, 'AppSupport', 'Claude', 'claude_desktop_config.json') };
  const newLoc = { homeDir: newHome, claudeHome: path.join(newHome, '.claude'), claudeJson: path.join(newHome, '.claude.json'), desktopConfig: path.join(newHome, 'AppSupport', 'Claude', 'claude_desktop_config.json') };
  const proj = path.join(oldHome, 'code', 'shop app');
  const enc = U.encodeProjectPath(proj);
  const ts = (m) => `2026-11-0${m}T10:00:00.000Z`;

  await U.writeText(path.join(proj, 'CLAUDE.md'), '# Shop app\nUse pnpm. Tests: pnpm test.\n');
  await U.writeJson(path.join(proj, '.mcp.json'), { mcpServers: { db: { command: 'npx', args: ['db-mcp'], env: { DB_PASSWORD: 'hunter2hunter2' } } } });
  await U.writeText(path.join(proj, 'report.html'), '<!DOCTYPE html><html><body><h1>Q4 report</h1><p>Revenue up.</p></body></html>');

  const lines = [
    { type: 'user', cwd: proj, gitBranch: 'main', sessionId: 's1', timestamp: ts(1), message: { role: 'user', content: '<system-reminder>noise</system-reminder>Build the checkout page' } },
    { type: 'assistant', cwd: proj, sessionId: 's1', timestamp: ts(1), message: { role: 'assistant', content: [{ type: 'text', text: 'Sure — **plan**:\n1. form\n2. API' }, { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: path.join(proj, 'gone.html'), content: '<!DOCTYPE html><html><body><h1>Draft artifact</h1></body></html>' } }] } },
    { type: 'user', cwd: proj, sessionId: 's1', timestamp: ts(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'assistant', cwd: proj, sessionId: 's1', timestamp: ts(2), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Artifact', input: { file_path: path.join(proj, 'gone.html') } }, { type: 'tool_use', id: 't3', name: 'Artifact', input: { file_path: path.join(proj, 'report.html') } }] } },
    { type: 'assistant', isSidechain: true, cwd: proj, sessionId: 's1', timestamp: ts(2), message: { role: 'assistant', content: 'subagent chatter' } },
    { type: 'summary', summary: 'Checkout page build' },
  ];
  await U.writeText(path.join(oldLoc.claudeHome, 'projects', enc, 's1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  await U.writeText(path.join(oldLoc.claudeHome, 'projects', enc, 'memory', 'MEMORY.md'), '- [Terse](feedback_terse.md) — be brief\n');
  await U.writeText(path.join(oldLoc.claudeHome, 'projects', enc, 'memory', 'feedback_terse.md'), '---\nname: terse-answers\ndescription: keep answers short\nmetadata:\n  type: feedback\n---\nUser wants short answers.\n**Why:** reads on phone.\n');
  await U.writeText(path.join(oldLoc.claudeHome, 'CLAUDE.md'), 'Always write tests first.\n');
  await U.writeJson(path.join(oldLoc.claudeHome, 'settings.json'), { model: 'opus', env: { ANTHROPIC_API_KEY: 'sk-ant-abcdefghijklmnopqrstuvwxyz', LOG: '1' }, permissions: { allow: ['Bash(npm test)'] } });
  await U.writeText(path.join(oldLoc.claudeHome, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\nDeploy steps.\n');
  await U.writeText(path.join(oldLoc.claudeHome, '.credentials.json'), '{"secret":"must-not-be-copied"}');
  await U.writeJson(oldLoc.claudeJson, { userID: 'abc', oauthAccount: { emailAddress: 'old@example.com' }, mcpServers: { github: { command: 'gh-mcp', env: { GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrstuvwxyz0123' } } }, projects: { [proj]: { mcpServers: { local: { command: 'x' } } } } });

  // claude.ai export
  const exp = path.join(tmp, 'claude-ai-export');
  await U.writeJson(path.join(exp, 'users.json'), [{ uuid: 'u1', full_name: 'Test User', email_address: 'old@example.com' }]);
  await U.writeJson(path.join(exp, 'conversations.json'), [
    {
      uuid: 'c1', name: 'Pricing page ideas', created_at: ts(3),
      chat_messages: [
        { sender: 'human', created_at: ts(3), text: 'Make a pricing page', content: [{ type: 'text', text: 'Make a pricing page <b>now</b>' }], attachments: [{ file_name: 'notes.txt', extracted_content: 'tiers: free, pro' }], files: [] },
        { sender: 'assistant', created_at: ts(3), content: [{ type: 'text', text: 'Here it is.' }, { type: 'tool_use', name: 'artifacts', input: { id: 'pricing', type: 'text/html', title: 'Pricing page', command: 'create', content: '<!DOCTYPE html><html><body><h1>Pricing</h1><p>Free</p><script>document.body.insertAdjacentHTML("beforeend","<p>JS ran</p>")</script></body></html>' } }] },
        { sender: 'human', created_at: ts(4), content: [{ type: 'text', text: 'Add Pro' }] },
        { sender: 'assistant', created_at: ts(4), content: [{ type: 'tool_use', name: 'artifacts', input: { id: 'pricing', command: 'update', old_str: '<p>Free</p>', new_str: '<p>Free</p><p>Pro</p>' } }, { type: 'tool_use', name: 'artifacts', input: { id: 'calc', type: 'application/vnd.ant.code', language: 'python', title: 'Calc', command: 'create', content: 'print(1+1)' } }] },
      ],
    },
    { uuid: 'c2', name: '', created_at: ts(5), chat_messages: [] },
  ]);
  await U.writeJson(path.join(exp, 'projects.json'), [{ uuid: 'p1', name: 'Marketing', description: 'Launch stuff', prompt_template: 'You are my marketing partner.', docs: [{ filename: 'brand.md', content: '# Brand voice\nFriendly.' }] }]);
  await U.writeJson(path.join(exp, 'memories.json'), [{ conversations_memory: 'User runs a small e-commerce shop and prefers concise answers.' }]);
  const exportZip = path.join(tmp, 'claude-ai-export.zip');
  await new Promise((resolve, reject) => {
    const { ZipArchive } = require('archiver');
    const out = fs.createWriteStream(exportZip);
    const a = new ZipArchive();
    out.on('close', resolve);
    a.on('error', reject);
    a.pipe(out);
    a.directory(exp, false);
    a.finalize();
  });

  // new computer already has Claude Code with one setting and the same project folder
  const newProj = path.join(newHome, 'code', 'shop app');
  await U.writeText(path.join(newProj, 'README.md'), 'cloned');
  await U.writeJson(path.join(newLoc.claudeHome, 'settings.json'), { model: 'sonnet', permissions: { allow: ['Bash(ls)'] } });

  return { oldLoc, newLoc, exportZip, proj, newProj, enc };
}

module.exports = { makeFixture };
