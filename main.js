'use strict';
// Electron shell: the guide window, two claude.ai windows (old and new account, each with its own
// separate sign-in), and a hidden window that prints pages to PDF.
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, session, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const U = require('./lib/util');
const { scan, exportBundle } = require('./lib/export');
const { openBundle, restoreClaudeCode } = require('./lib/import');

let win;
let lastRoot = null; // folder of the bundle opened on the import side

// claude.ai sees a normal Chrome browser, not "Electron", so its sign-in pages behave as usual.
app.userAgentFallback = app.userAgentFallback.replace(/\s(Electron|carryover|Carryover)\/\S+/g, '');

// ---------- folders ----------
const workDir = () => path.join(app.getPath('documents'), 'Claude Migration');
const dirs = () => ({
  work: workDir(),
  exportDir: path.join(workDir(), 'claude.ai data export'),
  artifactsDir: path.join(workDir(), 'Artifacts from old account'),
  archiveDir: workDir(),
});
// A file path that doesn't exist yet: "name.pdf", then "name (2).pdf", ...
function freePath(p) {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p);
  const base = p.slice(0, p.length - ext.length);
  for (let i = 2; ; i++) if (!fs.existsSync(`${base} (${i})${ext}`)) return `${base} (${i})${ext}`;
}
const ARTIFACT_EXT = ['.pdf', '.html', '.htm', '.svg', '.md', '.txt', '.csv', '.docx', '.xlsx', '.pptx', '.png', '.jpg', '.jpeg', '.json'];

// ---------- PDF rendering (local files only) ----------
const pdfWindows = {};
function pdfWindow(js) {
  const key = js ? 'js' : 'nojs';
  if (pdfWindows[key] && !pdfWindows[key].isDestroyed()) return pdfWindows[key];
  const w = new BrowserWindow({ show: false, width: 1100, height: 1400, webPreferences: { sandbox: true, javascript: js, contextIsolation: true, nodeIntegration: false, partition: 'carryover-render' } });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  pdfWindows[key] = w;
  return w;
}

async function renderPdf(htmlPath, pdfPath, { js }) {
  const w = pdfWindow(js);
  const load = w.loadFile(htmlPath);
  const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('page took too long to load')), 25000));
  await Promise.race([load, timeout]).catch((e) => {
    if (!/ERR_ABORTED/.test(e.message)) throw e;
  });
  await new Promise((r) => setTimeout(r, js ? 1500 : 150)); // let scripts and fonts settle
  const data = await w.webContents.printToPDF({ printBackground: true, pageSize: 'A4', margins: { marginType: 'default' } });
  await fs.promises.writeFile(pdfPath, data);
}

// ---------- guide window ----------
function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  win = new BrowserWindow({
    width: Math.min(1060, workArea.width),
    height: Math.min(820, workArea.height),
    x: workArea.x + 20,
    y: workArea.y + 20,
    minWidth: 860,
    minHeight: 600,
    title: 'Carryover',
    backgroundColor: '#faf9f7',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\/(claude\.ai|support\.claude\.com|docs\.claude\.com|code\.claude\.com|github\.com)\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

const send = (ch, p) => win && !win.isDestroyed() && win.webContents.send(ch, p);
const progress = (p) => send('progress', p);

// ---------- account windows ----------
// Each account gets its own browser storage ("partition"), so the old and new account can be
// signed in at the same time without touching each other or the user's normal browser.
// Carryover never sees passwords: the person signs in on claude.ai's own page.
const ACCOUNTS = {
  old: { partition: 'persist:carryover-old', title: 'OLD account · claude.ai' },
  new: { partition: 'persist:carryover-new', title: 'NEW account · claude.ai' },
};
const accountWins = {};
const lastDownloads = { old: [], new: [] };

const isClaude = (u) => /^https:\/\/([a-z0-9-]+\.)*claude\.ai(\/|$)/i.test(u);

function setupSession(which) {
  const ses = session.fromPartition(ACCOUNTS[which].partition);
  if (ses.__carryover) return ses;
  ses.__carryover = true;
  ses.setUserAgent(app.userAgentFallback);
  ses.setPermissionRequestHandler((wc, perm, cb) => cb(['clipboard-sanitized-write', 'fullscreen', 'notifications'].includes(perm)));
  ses.on('will-download', (_e, item) => {
    // Old account: every download lands in the migration folders automatically.
    // New account: downloads go to the normal Downloads folder.
    const name = U.safeName(item.getFilename() || 'download', 150);
    const ext = path.extname(name).toLowerCase();
    let dest;
    if (which === 'old') {
      const d = dirs();
      dest = freePath(path.join(ext === '.zip' ? d.exportDir : d.artifactsDir, name));
    } else {
      dest = freePath(path.join(app.getPath('downloads'), name));
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    item.setSavePath(dest);
    send('download', { which, state: 'started', name: path.basename(dest) });
    item.on('updated', () => send('download', { which, state: 'progress', name: path.basename(dest), received: item.getReceivedBytes(), total: item.getTotalBytes() }));
    item.once('done', (_ev, state) => {
      const rec = { which, state, name: path.basename(dest), path: dest, kind: ext === '.zip' ? 'export' : 'artifact' };
      if (state === 'completed') lastDownloads[which].push(rec);
      send('download', rec);
    });
  });
  return ses;
}

async function accountStatus(which) {
  const w = accountWins[which];
  const open = !!(w && !w.isDestroyed());
  const ses = setupSession(which);
  // Only checks whether a claude.ai session cookie exists; its value is never read or sent anywhere.
  const cookies = await ses.cookies.get({ url: 'https://claude.ai' }).catch(() => []);
  const hasSession = cookies.some((c) => /session/i.test(c.name) && c.value);
  const url = open ? w.webContents.getURL() : '';
  const onLogin = /\/(login|logout|magic-link|onboarding)/.test(url);
  return { which, open, url, signedIn: hasSession && !onLogin };
}
const pushStatus = async (which) => send('account', await accountStatus(which));

// Sign-in popups (Google, Apple) must open inside the same account window's storage and keep
// their link back to the page that opened them: Google's last step (/gsi/transform) hands the
// sign-in back through that link. Opened in the normal browser, it has nothing to hand back to
// and stays on a white page.
const isSignInPopup = (u) => /^https:\/\/(accounts\.google\.com|accounts\.youtube\.com|appleid\.apple\.com|idmsa\.apple\.com)(\/|$)/i.test(u);

function wirePopups(w, which) {
  // claude.ai and sign-in pages open inside this account's storage; anything else opens in the normal browser.
  w.webContents.setWindowOpenHandler(({ url: u }) => {
    if (isClaude(u) || isSignInPopup(u) || u === 'about:blank' || u === '') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          title: ACCOUNTS[which].title,
          width: isClaude(u) ? 1100 : 520,
          height: isClaude(u) ? 900 : 700,
          autoHideMenuBar: true,
          webPreferences: { partition: ACCOUNTS[which].partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
        },
      };
    }
    if (/^https:\/\//.test(u)) shell.openExternal(u);
    return { action: 'deny' };
  });
  // Popups can open popups of their own (Google's account chooser does); apply the same rules.
  w.webContents.on('did-create-window', (child) => {
    wirePopups(child, which);
    // When sign-in finishes in a popup, refresh the account badge.
    child.on('closed', () => pushStatus(which));
  });
}

function openAccount(which, url) {
  if (!ACCOUNTS[which]) throw new Error('unknown account');
  setupSession(which);
  let w = accountWins[which];
  if (!w || w.isDestroyed()) {
    const { workArea } = screen.getPrimaryDisplay();
    const width = Math.min(1180, Math.max(760, workArea.width - 480));
    w = new BrowserWindow({
      width,
      height: workArea.height - 40,
      x: workArea.x + workArea.width - width - 10,
      y: workArea.y + 20,
      title: ACCOUNTS[which].title,
      backgroundColor: '#ffffff',
      webPreferences: { partition: ACCOUNTS[which].partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    accountWins[which] = w;
    w.on('page-title-updated', (e) => {
      e.preventDefault();
      w.setTitle(`${ACCOUNTS[which].title} — ${w.webContents.getTitle()}`);
    });
    wirePopups(w, which);
    const ping = () => pushStatus(which);
    w.webContents.on('did-navigate', ping);
    w.webContents.on('did-navigate-in-page', ping);
    w.on('closed', () => {
      accountWins[which] = null;
      ping();
    });
  }
  // A link that starts a download (like the data export) "aborts" the page load; that's expected.
  w.loadURL(url || 'https://claude.ai/').catch(() => {});
  w.show();
  w.focus();
  return accountStatus(which);
}

// ---------- IPC ----------
ipcMain.handle('scan', () => scan());
ipcMain.handle('info', () => ({ platform: process.platform, version: require('./package.json').version, ...dirs() }));

ipcMain.handle('account-open', (_e, which, url) => {
  if (url && !isClaude(url)) throw new Error('Only claude.ai pages open here.');
  return openAccount(which, url);
});
// The data-export link from Anthropic's email. It must be https; it opens in the OLD account's window
// so the download is saved straight into the migration folder.
ipcMain.handle('account-open-export-link', (_e, url) => {
  const u = String(url || '').trim();
  if (!/^https:\/\/\S+$/.test(u)) throw new Error('Paste the full link from the email. It starts with https://');
  return openAccount('old', u);
});
ipcMain.handle('account-status', (_e, which) => accountStatus(which));
ipcMain.handle('account-signout', async (_e, which) => {
  const w = accountWins[which];
  if (w && !w.isDestroyed()) w.close();
  await setupSession(which).clearStorageData();
  return accountStatus(which);
});
// Saves the page shown in the old account's window as a PDF in the artifacts folder.
ipcMain.handle('account-save-pdf', async () => {
  const w = accountWins.old;
  if (!w || w.isDestroyed()) throw new Error('Open the old account window first.');
  const title = U.safeName(w.webContents.getTitle().replace(/\s*[-|–]\s*Claude\s*$/i, '') || 'claude.ai page', 120);
  const data = await w.webContents.printToPDF({ printBackground: true, pageSize: 'A4', margins: { marginType: 'default' } });
  const dest = freePath(path.join(dirs().artifactsDir, `${title}.pdf`));
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  await fs.promises.writeFile(dest, data);
  return { name: path.basename(dest), path: dest };
});

// What has been collected so far from the old account.
ipcMain.handle('collected', async () => {
  const d = dirs();
  const list = async (dir, exts) => {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for await (const f of U.walk(dir)) if (!exts || exts.includes(path.extname(f).toLowerCase())) out.push({ path: f, rel: path.relative(dir, f), size: fs.statSync(f).size, mtime: fs.statSync(f).mtimeMs });
    return out.sort((a, b) => b.mtime - a.mtime);
  };
  return { exports: await list(d.exportDir, ['.zip']), artifacts: await list(d.artifactsDir, ARTIFACT_EXT), ...d };
});
// Copies a folder of artifacts the person already has (for example PDFs) into the artifacts folder.
ipcMain.handle('add-artifact-folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a folder of artifact files (PDF, HTML, Markdown…)', properties: ['openDirectory'] });
  if (r.canceled) return null;
  const src = r.filePaths[0];
  const dest = path.join(dirs().artifactsDir, path.basename(src));
  let n = 0;
  for await (const f of U.walk(src)) {
    if (!ARTIFACT_EXT.includes(path.extname(f).toLowerCase())) continue;
    const to = path.join(dest, path.relative(src, f));
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.copyFile(f, to);
    n++;
  }
  return { copied: n, dest };
});

ipcMain.handle('pick', async (_e, kind) => {
  const zip = (title) => dialog.showOpenDialog(win, { title, properties: ['openFile'], filters: [{ name: 'Zip', extensions: ['zip'] }] });
  if (kind === 'claudeAiExport') {
    const r = await zip('Choose your claude.ai data export (.zip)');
    if (r.canceled) return null;
    const dest = freePath(path.join(dirs().exportDir, path.basename(r.filePaths[0])));
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.copyFile(r.filePaths[0], dest);
    return dest;
  }
  if (kind === 'bundle') {
    const r = await zip('Choose the migration zip');
    return r.canceled ? null : r.filePaths[0];
  }
  return null;
});

ipcMain.handle('export', async (_e, opts) => {
  const stamp = new Date().toISOString().slice(0, 10);
  const r = await dialog.showSaveDialog(win, {
    title: 'Save migration zip',
    defaultPath: path.join(app.getPath('desktop'), `Claude-migration-${stamp}.zip`),
    filters: [{ name: 'Zip', extensions: ['zip'] }],
  });
  if (r.canceled) return { canceled: true };
  const d = dirs();
  const extra = fs.existsSync(d.artifactsDir) ? d.artifactsDir : null;
  const claudeAiExport = opts.claudeAiExport && fs.existsSync(opts.claudeAiExport) ? opts.claudeAiExport : null;
  return exportBundle({ ...opts, claudeAiExport, extraArtifactsDir: extra, outZip: r.filePath, appVersion: app.getVersion(), tempDir: app.getPath('temp') }, { renderPdf, progress });
});

ipcMain.handle('open-bundle', async (_e, zipPath) => {
  const { root, manifest } = await openBundle(zipPath, dirs().archiveDir, progress);
  lastRoot = root;
  const memoryText = await fs.promises.readFile(path.join(root, 'MEMORY_IMPORT.txt'), 'utf8').catch(() => '');
  return { root, manifest, memoryText };
});

ipcMain.handle('restore-code', async () => {
  if (!lastRoot) throw new Error('Open a migration zip first.');
  const manifest = await U.readJson(path.join(lastRoot, 'manifest.json'));
  return restoreClaudeCode(lastRoot, manifest, U.defaultLocations(), progress);
});

// Only files inside the opened bundle can be read or revealed.
const inBundle = (rel) => {
  if (!lastRoot) throw new Error('No bundle open');
  const p = path.resolve(lastRoot, rel || '.');
  if (p !== lastRoot && !p.startsWith(lastRoot + path.sep)) throw new Error('Path outside bundle');
  return p;
};
ipcMain.handle('read-text', async (_e, rel) => fs.promises.readFile(inBundle(rel), 'utf8'));
ipcMain.handle('reveal', (_e, rel) => shell.showItemInFolder(inBundle(rel)));
ipcMain.handle('open-path', (_e, rel) => shell.openPath(inBundle(rel)));
// Reveal only files Carryover itself made or collected.
ipcMain.handle('reveal-abs', (_e, p) => {
  if (typeof p !== 'string' || !fs.existsSync(p)) return false;
  const r = path.resolve(p);
  const ok = r.startsWith(workDir() + path.sep) || r === workDir() || /\.zip$/i.test(r);
  if (ok) shell.showItemInFolder(r);
  return ok;
});
ipcMain.handle('open-dir', async (_e, which) => {
  const d = dirs()[which];
  if (!d) return;
  await fs.promises.mkdir(d, { recursive: true });
  shell.openPath(d);
});
ipcMain.handle('copy', (_e, text) => clipboard.writeText(String(text)));
ipcMain.handle('open-url', (_e, url) => /^https:\/\/(claude\.ai|support\.claude\.com|code\.claude\.com|docs\.claude\.com)\//.test(url) && shell.openExternal(url));
ipcMain.handle('open-terminal', () => shell.openPath(process.platform === 'darwin' ? '/System/Applications/Utilities/Terminal.app' : 'cmd.exe'));

// ---------- self test (used by `npm run selftest` and CI) ----------
async function selftest() {
  const os = require('os');
  const { makeFixture } = require('./scripts/fixture');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carryover-selftest-'));
  const fx = await makeFixture(tmp);
  const out = path.join(tmp, 'bundle.zip');
  const res = await exportBundle({ loc: fx.oldLoc, claudeAiExport: fx.exportZip, outZip: out, tempDir: tmp }, { renderPdf, progress: (p) => console.log(`[${p.phase}] ${p.msg}`) });
  console.log('EXPORT', JSON.stringify({ ...res, redactedPaths: res.redactedPaths.length }, null, 1));
  const { root, manifest } = await openBundle(out, path.join(tmp, 'archive'));
  const rep = await restoreClaudeCode(root, manifest, fx.newLoc);
  console.log('RESTORE', JSON.stringify(rep, null, 1));
  console.log('SELFTEST_DIR', tmp);
  const pdf = fs.readFileSync(path.join(root, 'START_HERE.html'), 'utf8').length > 0;
  const ok = res.counts.pdfs > 0 && res.counts.sessions > 0 && res.counts.chats > 0 && rep.added > 0 && pdf;
  console.log(ok ? 'SELFTEST PASS' : 'SELFTEST FAIL');
  app.exit(ok ? 0 : 1);
}

app.whenReady().then(() => {
  if (process.argv.includes('--selftest')) return selftest().catch((e) => (console.error(e), app.exit(1)));
  createWindow();
  app.on('activate', () => (!win || win.isDestroyed()) && createWindow());
});
app.on('window-all-closed', () => {
  if (!process.argv.includes('--selftest')) app.quit();
});
