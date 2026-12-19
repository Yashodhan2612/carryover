'use strict';
// Node-only end-to-end check of export + import logic (PDFs stubbed). Run: npm test
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { makeFixture } = require('./fixture');
const { exportBundle } = require('../lib/export');
const { openBundle, restoreClaudeCode } = require('../lib/import');
const U = require('../lib/util');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carryover-smoke-'));
  const fx = await makeFixture(tmp);
  const out = path.join(tmp, 'bundle.zip');
  const stubPdf = async (_h, pdf) => fs.promises.writeFile(pdf, '%PDF-stub');
  // A folder of already-made artifact PDFs, as the in-app export produces.
  const extra = path.join(tmp, 'extra');
  fs.mkdirSync(path.join(extra, 'Docs'), { recursive: true });
  fs.writeFileSync(path.join(extra, 'Docs', 'Plan.pdf'), '%PDF-1.7 doc');
  fs.writeFileSync(path.join(extra, 'INDEX.md'), '# index');
  const res = await exportBundle({ loc: fx.oldLoc, claudeAiExport: fx.exportZip, extraArtifactsDir: extra, outZip: out, tempDir: tmp, keepStaging: true }, { renderPdf: stubPdf });

  assert.strictEqual(res.counts.sessions, 1, 'one session');
  assert.strictEqual(res.counts.chats, 1, 'one non-empty chat');
  assert.strictEqual(res.counts.claudeAiProjects, 1);
  assert.strictEqual(res.counts.memories, 1);
  assert.ok(res.counts.artifacts >= 4, `artifacts: ${res.counts.artifacts}`);
  assert.ok(res.redactedPaths.some((p) => p.includes('ANTHROPIC_API_KEY')), 'settings key redacted');
  assert.ok(res.redactedPaths.some((p) => p.includes('GITHUB_TOKEN')), 'mcp token redacted');

  const { root, manifest } = await openBundle(out, path.join(tmp, 'archive'));
  const all = [];
  for await (const f of U.walk(root)) all.push(path.relative(root, f));
  const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
  assert.ok(!all.some((f) => f.includes('.credentials')), 'credentials never exported');
  assert.ok(!JSON.stringify(all.map((f) => (f.endsWith('.json') ? read(f) : ''))).includes('sk-ant-abcdef'), 'no raw API key in json files');
  const pricing = all.find((f) => /artifacts[\\/]claude-ai[\\/]Pricing page\.html$/.test(f));
  assert.ok(pricing && read(pricing).includes('<p>Pro</p>'), 'artifact update applied');
  assert.ok(all.some((f) => /Calc\.py$/.test(f)), 'code artifact saved with extension');
  assert.ok(all.some((f) => /Draft artifact|gone\.html|gone/.test(f) || /artifacts[\\/]claude-code[\\/]gone\.html$/.test(f)), 'artifact recovered from Write when file is gone');
  assert.ok(all.some((f) => /claude-ai[\\/]projects[\\/]Marketing[\\/]knowledge[\\/]brand\.md$/.test(f)));
  const ctx = read('CONTEXT.md');
  assert.ok(ctx.includes('User wants short answers') && ctx.includes('Marketing') && ctx.includes('e-commerce'), 'context dossier has style, projects, memory');
  const transcript = all.find((f) => f.includes('Checkout page build') && f.endsWith('.html'));
  const th = read(transcript);
  assert.ok(!th.includes('noise') && !th.includes('subagent chatter') && th.includes('<strong>plan</strong>'), 'transcript cleaned and rendered');
  assert.ok(read(all.find((f) => f.includes('Pricing page ideas') && f.endsWith('.html'))).includes('&lt;b&gt;now&lt;/b&gt;'), 'raw html in chat is escaped');
  const added = all.find((f) => /artifacts[\\/]added[\\/]Docs[\\/]Plan\.pdf$/.test(f));
  assert.ok(added && read(added) === '%PDF-1.7 doc', 'extra PDF copied as-is, subfolder kept');
  assert.ok(!all.some((f) => /artifacts[\\/]added[\\/]INDEX/.test(f)), 'export INDEX.md skipped');
  assert.ok(all.some((f) => /upload-to-new-account[\\/]chat-history-part-01\.md$/.test(f)));

  const rep = await restoreClaudeCode(root, manifest, fx.newLoc);
  const newEnc = U.encodeProjectPath(fx.newProj);
  const restored = path.join(fx.newLoc.claudeHome, 'projects', newEnc, 's1.jsonl');
  assert.ok(fs.existsSync(restored), 'session moved to new home path');
  assert.ok(fs.readFileSync(restored, 'utf8').includes(JSON.stringify(fx.newProj).slice(1, -1)), 'cwd rewritten');
  assert.ok(fs.existsSync(path.join(fx.newLoc.claudeHome, 'projects', newEnc, 'memory', 'feedback_terse.md')), 'memory restored');
  const settings = JSON.parse(fs.readFileSync(path.join(fx.newLoc.claudeHome, 'settings.json'), 'utf8'));
  assert.strictEqual(settings.model, 'sonnet', 'existing setting wins');
  assert.deepStrictEqual(settings.permissions.allow.sort(), ['Bash(ls)', 'Bash(npm test)'].sort(), 'permissions unioned');
  assert.ok(!('ANTHROPIC_API_KEY' in settings.env) && settings.env.LOG === '1', 'redacted secret not written');
  assert.ok(rep.needsSecrets.some((s) => s.includes('ANTHROPIC_API_KEY')));
  assert.ok(fs.existsSync(path.join(fx.newProj, 'CLAUDE.md')), 'project CLAUDE.md restored');
  const cj = JSON.parse(fs.readFileSync(fx.newLoc.claudeJson, 'utf8'));
  assert.ok(cj.mcpServers.github && !cj.oauthAccount, 'mcp merged, no account identity copied');
  assert.ok(cj.projects[fx.newProj].mcpServers.local, 'project mcp path rewritten');
  assert.ok(fs.existsSync(path.join(rep.backupDir, 'settings.json')), 'backup taken');

  // Running restore twice must be harmless.
  const rep2 = await restoreClaudeCode(root, manifest, fx.newLoc);
  assert.strictEqual(rep2.added, 0, 'second restore adds nothing');

  console.log('smoke OK', JSON.stringify(res.counts), 'warnings:', res.warnings.length);
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
