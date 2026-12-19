'use strict';
const api = window.carryover;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (n) => Number(n || 0).toLocaleString();
const kb = (b) => (b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const stat = (label, n) => `<div class="stat"><b>${typeof n === 'number' ? fmt(n) : esc(n)}</b>${esc(label)}</div>`;

// ---------- saved progress ----------
const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(`carryover:${k}`);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(`carryover:${k}`, JSON.stringify(v));
    } catch {}
  },
};
const state = { claudeAiExport: store.get('claudeAiExport', null), lastZip: store.get('lastZip', null), bundle: null, busy: false, dirs: {}, acct: { old: {}, new: {} } };
let done = store.get('done', {});

// ---------- navigation ----------
const ORDER = $$('#nav [data-go]').map((a) => a.dataset.go);
function go(page) {
  if (!ORDER.includes(page)) page = 'welcome';
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === `p-${page}`));
  $$('#nav [data-go]').forEach((a) => a.classList.toggle('active', a.dataset.go === page));
  $('#main').scrollTop = 0;
  store.set('page', page);
  if (page === 'old-zip') renderZipChecklist();
  if (page === 'done') renderFinal();
  if (page === 'old-export' || page === 'old-artifacts' || page === 'old-zip') refreshCollected();
}
function renderDone() {
  $$('#nav [data-go]').forEach((a) => a.classList.toggle('done', !!done[a.dataset.go]));
  $$('[data-done]').forEach((cb) => (cb.checked = !!done[cb.dataset.done]));
}
function markDone(step, v = true) {
  done[step] = v;
  store.set('done', done);
  renderDone();
}

document.addEventListener('click', (e) => {
  const g = e.target.closest('[data-go]');
  if (g) return go(g.dataset.go);
  if (e.target.closest('[data-next]')) {
    const cur = store.get('page', 'welcome');
    return go(ORDER[Math.min(ORDER.length - 1, ORDER.indexOf(cur) + 1)]);
  }
  const c = e.target.closest('[data-copy]');
  if (c) return copyWithFeedback(c, c.dataset.copy);
  const o = e.target.closest('[data-acct-open]');
  if (o) return openAccount(o.dataset.acctOpen, o.dataset.urlPath);
  const so = e.target.closest('[data-acct-signout]');
  if (so) return signOut(so.dataset.acctSignout);
  const d = e.target.closest('[data-open-dir]');
  if (d) return api.openDir(d.dataset.openDir);
});
document.addEventListener('change', (e) => {
  if (e.target.matches('[data-done]')) markDone(e.target.dataset.done, e.target.checked);
});

async function copyWithFeedback(btn, text) {
  await api.copy(text);
  const old = btn.textContent;
  btn.textContent = 'Copied ✓';
  setTimeout(() => (btn.textContent = old), 1400);
}
let progressTarget = null;
api.onProgress((p) => {
  if (!progressTarget) return;
  progressTarget.classList.remove('hidden');
  $('.bar i', progressTarget).style.width = `${Math.round((p.pct || 0) * 100)}%`;
  $('.msg', progressTarget).textContent = p.msg || '';
});

// ---------- accounts ----------
const LABEL = { old: 'Old account', new: 'New account' };
function renderAccount(s) {
  state.acct[s.which] = s;
  const pill = $(`#pill-${s.which}`);
  pill.classList.toggle('ok', !!s.signedIn);
  pill.classList.toggle('open', !!s.open && !s.signedIn);
  $('.st', pill).textContent = s.signedIn ? (s.open ? 'signed in · window open' : 'signed in') : s.open ? 'window open · sign in there' : 'not signed in';
  $$(`[data-acct-status="${s.which}"]`).forEach((el) => {
    el.className = `status-line ${s.signedIn ? 'ok' : s.open ? 'wait' : ''}`;
    el.textContent = s.signedIn
      ? `✓ ${LABEL[s.which]} is signed in.${s.open ? '' : ' Its window is closed. Open it again any time.'}`
      : s.open
        ? `Waiting for you to sign in, in the window titled "${s.which.toUpperCase()} account · claude.ai".`
        : '';
  });
  // The sign-in step is ticked exactly when the account really is signed in.
  const step = `${s.which}-signin`;
  if (!!done[step] !== !!s.signedIn) markDone(step, !!s.signedIn);
}
async function openAccount(which, urlPath) {
  try {
    renderAccount(await api.accountOpen(which, urlPath ? `https://claude.ai${urlPath}` : undefined));
  } catch (e) {
    alert(e.message);
  }
}
async function signOut(which) {
  if (!confirm(`Sign Carryover's ${LABEL[which].toLowerCase()} window out? This clears only Carryover's window, not your browser or the Claude app.`)) return;
  renderAccount(await api.accountSignOut(which));
  markDone(`${which}-signin`, false);
}
api.onAccount(renderAccount);
const pollAccounts = () => ['old', 'new'].forEach((w) => api.accountStatus(w).then(renderAccount).catch(() => {}));
setInterval(pollAccounts, 4000);

// ---------- downloads from the account windows ----------
api.onDownload((d) => {
  if (d.which !== 'old') return;
  const box = d.kind === 'export' || /\.zip$/i.test(d.name) ? $('#export-dl') : $('#artifact-dl');
  box.classList.remove('hidden');
  if (d.state === 'started') box.innerHTML = `Downloading <b>${esc(d.name)}</b>…`;
  else if (d.state === 'progress') box.innerHTML = `Downloading <b>${esc(d.name)}</b>… ${d.total ? Math.round((100 * d.received) / d.total) + '%' : kb(d.received)}`;
  else if (d.state === 'completed') {
    box.innerHTML = `✓ Saved <b>${esc(d.name)}</b>`;
    if (d.kind === 'export') {
      state.claudeAiExport = d.path;
      store.set('claudeAiExport', d.path);
      markDone('old-export');
    }
    refreshCollected();
  } else box.innerHTML = `Download of <b>${esc(d.name)}</b> ${esc(d.state)}. Try again.`;
});

async function refreshCollected() {
  const c = await api.collected();
  if (state.claudeAiExport && !c.exports.some((f) => f.path === state.claudeAiExport)) state.claudeAiExport = null;
  if (!state.claudeAiExport && c.exports[0]) state.claudeAiExport = c.exports[0].path;
  store.set('claudeAiExport', state.claudeAiExport);
  $('#export-files').innerHTML = c.exports.length
    ? c.exports
        .map(
          (f) => `<label class="item"><span><input type="radio" name="exp" value="${esc(f.path)}" ${f.path === state.claudeAiExport ? 'checked' : ''}> <span class="name">${esc(f.rel)}</span> <span class="desc">${kb(f.size)}</span></span></label>`
        )
        .join('')
    : '<p class="muted">Nothing yet. Paste the link from the email above, or choose the zip if you already downloaded it.</p>';
  $$('#export-files input[type=radio]').forEach((r) =>
    r.addEventListener('change', () => {
      state.claudeAiExport = r.value;
      store.set('claudeAiExport', r.value);
    })
  );
  $('#artifact-count').textContent = c.artifacts.length;
  $('#artifact-files').innerHTML = c.artifacts.length
    ? c.artifacts.map((f) => `<div class="item"><span class="name">${esc(f.rel)}</span><span class="desc">${kb(f.size)}</span></div>`).join('')
    : '<p class="muted">Nothing yet.</p>';
  state.collected = c;
  if (c.exports.length && !done['old-export']) markDone('old-export');
  return c;
}

// Sign-in link from Claude's email, opened in that account's own window.
document.querySelectorAll('[data-signin-link-go]').forEach((b) =>
  b.addEventListener('click', async () => {
    const which = b.dataset.signinLinkGo;
    const input = document.querySelector(`[data-signin-link="${which}"]`);
    try {
      renderAccount(await api.accountOpenSigninLink(which, input.value));
      input.value = '';
    } catch (e) {
      alert(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
  })
);
// Someone clicked "Continue with Google": point them at the email steps.
api.onSigninHelp(({ which }) => {
  const step = which === 'old' ? 'old-signin' : 'new-signin';
  if (store.get('page') !== step) go(step);
  const n = document.querySelector(`[data-google-help="${which}"]`);
  if (n) {
    n.classList.remove('flash');
    void n.offsetWidth;
    n.classList.add('flash');
  }
});

$('#export-link-go').addEventListener('click', async () => {
  try {
    renderAccount(await api.accountOpenExportLink($('#export-link').value));
    $('#export-dl').classList.remove('hidden');
    $('#export-dl').textContent = 'Opening the link in the old account window… the download starts there.';
  } catch (e) {
    alert(e.message);
  }
});
$('#pick-export').addEventListener('click', async () => {
  const p = await api.pick('claudeAiExport');
  if (!p) return;
  state.claudeAiExport = p;
  store.set('claudeAiExport', p);
  markDone('old-export');
  refreshCollected();
});
$('#save-page-pdf').addEventListener('click', async (e) => {
  const btn = e.target;
  btn.disabled = true;
  try {
    const r = await api.accountSavePdf();
    $('#artifact-dl').classList.remove('hidden');
    $('#artifact-dl').innerHTML = `✓ Saved <b>${esc(r.name)}</b>`;
    refreshCollected();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
  }
});
$('#add-artifact-folder').addEventListener('click', async () => {
  const r = await api.addArtifactFolder();
  if (!r) return;
  $('#artifact-dl').classList.remove('hidden');
  $('#artifact-dl').innerHTML = `✓ Added ${fmt(r.copied)} files`;
  refreshCollected();
});

// ---------- Claude Code scan ----------
async function loadScan() {
  try {
    const s = await api.scan();
    state.scan = s;
    if (!s.present) {
      $('#code-status').textContent = 'No Claude Code data on this Mac. That is fine if you only use claude.ai.';
      $('#code-dot').className = 'dot warn';
      return;
    }
    $('#code-dot').className = 'dot ok';
    $('#code-status').textContent = `Found in ${s.loc.claudeHome}. All of it goes into the zip; sign-in data stays behind.`;
    $('#code-stats').innerHTML = [stat('sessions', s.sessions), stat('projects', s.projects), stat('memories', s.memories), stat('skills', s.skills), stat('of history', s.sizeLabel)].join('');
  } catch (e) {
    $('#code-status').textContent = `Could not read Claude Code data: ${e.message}`;
  }
}

// ---------- create zip ----------
function check(ok, text, sub, go) {
  return `<div class="check ${ok ? 'ok' : 'miss'}"><span class="mark">${ok ? '✓' : '–'}</span><div><b>${text}</b><div class="desc">${sub}</div></div>${go ? `<button class="btn tiny ghost" data-go="${go}">Go</button>` : ''}</div>`;
}
async function renderZipChecklist() {
  const c = state.collected || (await refreshCollected());
  const s = state.scan;
  $('#zip-checklist').innerHTML = [
    check(!!state.claudeAiExport, 'claude.ai data export', state.claudeAiExport ? esc(state.claudeAiExport.split('/').pop()) : 'Not added yet. Without it, chats, projects and claude.ai memory are left out.', state.claudeAiExport ? '' : 'old-export'),
    check(c.artifacts.length > 0, 'Artifacts', c.artifacts.length ? `${fmt(c.artifacts.length)} files saved` : 'None saved. Optional.', c.artifacts.length ? '' : 'old-artifacts'),
    check(!!s?.present, 'Claude Code', s?.present ? `${fmt(s.sessions)} sessions, ${fmt(s.memories)} memories, ${fmt(s.skills)} skills` : 'None on this Mac. Optional.', ''),
  ].join('');
}

$('#do-export').addEventListener('click', async () => {
  if (state.busy) return;
  if (!state.claudeAiExport && !confirm('No claude.ai data export added yet, so chats, projects and claude.ai memory will be left out. Create the zip anyway?')) return;
  state.busy = true;
  const btn = $('#do-export');
  btn.disabled = true;
  $('#exp-result').classList.add('hidden');
  progressTarget = $('#exp-progress');
  try {
    const r = await api.exportBundle({
      claudeAiExport: state.claudeAiExport,
      makePdfs: $('#opt-pdf').checked,
      includeMcp: $('#opt-mcp').checked,
      redactSecrets: $('#opt-redact').checked,
      includeFileHistory: $('#opt-history').checked,
    });
    if (r.canceled) return progressTarget.classList.add('hidden');
    state.lastZip = r.outZip;
    store.set('lastZip', r.outZip);
    markDone('old-zip');
    const c = r.counts;
    $('#exp-result').innerHTML = `
      <h3>✓ Migration zip ready · ${esc(r.sizeLabel)}</h3>
      <p class="file">${esc(r.outZip)}</p>
      <div class="stats">${[stat('chats', c.chats), stat('code sessions', c.sessions), stat('code projects', c.projects), stat('claude.ai projects', c.claudeAiProjects), stat('artifacts', c.artifacts), stat('memories', c.memories), stat('PDFs', c.pdfs)].join('')}</div>
      ${r.redactedPaths.length ? `<div class="note warn"><b>${r.redactedPaths.length} secrets removed</b> from settings files. You'll re-enter them on the new account.</div>` : ''}
      ${r.warnings.length ? `<details><summary class="muted">${r.warnings.length} notes</summary><ul>${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}
      <p><b>Next:</b> same Mac? Click <b>Start Part B</b>. Another Mac? Copy this zip there privately, install Carryover, and open Part B.</p>
      <div class="row"><button class="btn" id="reveal-zip">Show zip in Finder</button></div>`;
    $('#exp-result').classList.remove('hidden');
    $('#reveal-zip').addEventListener('click', () => api.revealAbs(r.outZip));
    $('#use-last-zip').classList.remove('hidden');
  } catch (e) {
    $('#exp-result').innerHTML = `<h3>Export failed</h3><p>${esc(e.message)}</p>`;
    $('#exp-result').classList.remove('hidden');
  } finally {
    state.busy = false;
    btn.disabled = false;
  }
});

// ---------- open bundle ----------
async function openBundle(zip) {
  progressTarget = $('#imp-progress');
  $('#pick-bundle').disabled = true;
  try {
    state.bundle = await api.openBundle(zip);
    renderImport();
    markDone('new-open');
  } catch (e) {
    alert(e.message);
  } finally {
    $('#pick-bundle').disabled = false;
    progressTarget.classList.add('hidden');
  }
}
$('#pick-bundle').addEventListener('click', async () => {
  const zip = await api.pick('bundle');
  if (zip) openBundle(zip);
});
$('#use-last-zip').addEventListener('click', () => state.lastZip && openBundle(state.lastZip));

function renderImport() {
  const { manifest: m, memoryText, root } = state.bundle;
  const c = m.counts;
  $('#imp-summary').innerHTML = `<h3>✓ Opened: bundle from ${esc(m.source.name || 'your old account')}, made ${esc(m.createdAt.slice(0, 10))}</h3>
    <div class="stats">${[stat('chats', c.chats), stat('code sessions', c.sessions), stat('claude.ai projects', c.claudeAiProjects), stat('artifacts', c.artifacts), stat('memories', c.memories), stat('PDFs', c.pdfs)].join('')}</div>
    <p class="file">Unpacked to ${esc(root)}</p>`;
  $('#imp-summary').classList.remove('hidden');
  $('#memory-text').value = memoryText;

  const pdone = store.get(`proj:${m.createdAt}`, {});
  $('#project-list').innerHTML = m.claudeAiProjects.length
    ? m.claudeAiProjects
        .map(
          (p, i) => `<div class="item proj ${pdone[i] ? 'done' : ''}"><label class="grow"><input type="checkbox" data-proj-done="${i}" ${pdone[i] ? 'checked' : ''}> <span><span class="name">${esc(p.name)}</span><span class="desc"> · ${p.docs.length} knowledge files${p.instructions ? '' : ' · no instructions'}</span></span></label>
          <div class="row"><button class="btn tiny" data-proj-name="${i}">Copy name</button><button class="btn tiny" data-proj-copy="${i}" ${p.instructions ? '' : 'disabled'}>Copy instructions</button><button class="btn tiny ghost" data-proj-files="${i}">Show files</button></div></div>`
        )
        .join('')
    : '<p class="muted">No claude.ai projects in this bundle.</p>';
  $$('[data-proj-done]').forEach((b) =>
    b.addEventListener('change', () => {
      pdone[b.dataset.projDone] = b.checked;
      store.set(`proj:${m.createdAt}`, pdone);
      b.closest('.item').classList.toggle('done', b.checked);
    })
  );
  $$('[data-proj-name]').forEach((b) => b.addEventListener('click', () => copyWithFeedback(b, m.claudeAiProjects[b.dataset.projName].name)));
  $$('[data-proj-copy]').forEach((b) => b.addEventListener('click', async () => copyWithFeedback(b, await api.readText(`${m.claudeAiProjects[b.dataset.projCopy].dir}/INSTRUCTIONS.md`))));
  $$('[data-proj-files]').forEach((b) => b.addEventListener('click', () => api.openPath(m.claudeAiProjects[b.dataset.projFiles].dir)));

  $('#upload-list').innerHTML = m.uploadFiles.length
    ? `<div class="item"><span><span class="name">${m.uploadFiles.length} history file${m.uploadFiles.length > 1 ? 's' : ''}</span><span class="desc"> · ${m.uploadFiles.map((f) => esc(f.split('/').pop())).join(', ')}</span></span><button class="btn tiny" id="show-uploads">Show files</button></div>`
    : '<p class="muted">No history files in this bundle.</p>';
  $('#show-uploads')?.addEventListener('click', () => api.openPath(m.uploadFiles[0].split('/').slice(0, -1).join('/') || '.'));
}

$('#copy-memory').addEventListener('click', (e) => {
  if (!$('#memory-text').value) return alert('Open the migration zip first (Part B, step 1).');
  copyWithFeedback(e.target, $('#memory-text').value);
});
const needBundle = (fn) => () => (state.bundle ? fn() : alert('Open the migration zip first (Part B, step 1).'));
$('#show-artifacts').addEventListener('click', needBundle(() => api.openPath('artifacts')));
$('#open-index').addEventListener('click', needBundle(() => api.openPath('START_HERE.html')));
$('#open-archive').addEventListener('click', needBundle(() => api.reveal('START_HERE.html')));
$('#open-terminal').addEventListener('click', () => api.openTerminal());

$('#do-restore').addEventListener(
  'click',
  needBundle(async () => {
    const btn = $('#do-restore');
    btn.disabled = true;
    progressTarget = $('#restore-progress');
    const box = $('#restore-report');
    try {
      const r = await api.restoreCode();
      box.innerHTML = `<p><b>✓ Restored.</b> ${fmt(r.added)} files added, ${fmt(r.updated)} sessions updated, ${fmt(r.same)} already up to date.</p>
      ${r.pathRewrite ? `<p class="muted">Folder paths changed from <code>${esc(r.pathRewrite.from)}</code> to <code>${esc(r.pathRewrite.to)}</code>, so sessions show up under the right projects.</p>` : ''}
      ${r.merged.length ? `<p class="muted">Merged: ${r.merged.map(esc).join(', ')}</p>` : ''}
      ${r.needsSecrets.length ? `<div class="note warn"><b>Re-enter these secrets</b> (removed for safety):<ul>${r.needsSecrets.map((s) => `<li><code>${esc(s)}</code></li>`).join('')}</ul></div>` : ''}
      ${r.conflicts.length ? `<details><summary class="muted">${r.conflicts.length} files differed; the old version was saved next to yours as *.from-old-account</summary><ul>${r.conflicts.map((s) => `<li><code>${esc(s)}</code></li>`).join('')}</ul></details>` : ''}
      ${r.projectFilesMissing.length ? `<details><summary class="muted">${r.projectFilesMissing.length} project folders aren't on this Mac yet; their CLAUDE.md files are in the archive</summary><ul>${r.projectFilesMissing.map((p) => `<li><code>${esc(p.cwd)}</code></li>`).join('')}</ul></details>` : ''}
      <p class="muted">Backup of anything changed: <code>${esc(r.backupDir)}</code></p>`;
      box.classList.remove('hidden');
    } catch (e) {
      box.innerHTML = `<p><b>Restore failed:</b> ${esc(e.message)}</p>`;
      box.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      progressTarget.classList.add('hidden');
    }
  })
);

// ---------- finish ----------
function renderFinal() {
  const links = $$('#nav .step-link');
  const n = links.filter((a) => done[a.dataset.go]).length;
  $('#final-checklist').innerHTML =
    `<p><b>${n} of ${links.length}</b> steps ticked.</p>` + links.map((a) => check(!!done[a.dataset.go], esc(a.textContent), '', done[a.dataset.go] ? '' : a.dataset.go)).join('');
}

// ---------- init ----------
api.info().then((i) => {
  state.dirs = i;
  $('#archive-dir').textContent = i.archiveDir;
  $('#version').textContent = `v${i.version}`;
});
if (state.lastZip) $('#use-last-zip').classList.remove('hidden');
renderDone();
loadScan();
pollAccounts();
refreshCollected();
go(store.get('page', 'welcome'));
