# Carryover

A Mac app (Windows works too) that moves everything from one Claude account to another, step by step.

- **Part A, old account:** sign in to the old account inside Carryover, request the official data export, save your artifacts, and create one migration zip that also holds your Claude Code data.
- **Part B, new account:** open the zip, sign in to the new account inside Carryover, and follow the guided steps for memory, projects, chat history, artifacts and Claude Code.

Each account gets its own claude.ai window with its own separate sign-in, so both can be open at once without touching your normal browser. You sign in on claude.ai's own page; Carryover never sees passwords.

## What moves, and how

| What | In the zip | On the new account |
|---|---|---|
| Claude Code sessions (every project) | Raw logs + readable HTML + PDF | Restored automatically. `claude --resume` works in each project folder. |
| Claude Code memory, CLAUDE.md, skills, agents, commands, hooks, output styles, plans, settings, plugin list | Copied as-is (API keys removed) | Restored automatically. Settings are merged and this computer's values win. |
| MCP servers (Claude Code + Claude Desktop) | Config with secrets removed | Added if missing. Carryover lists which secrets to re-enter. |
| claude.ai chats | HTML + PDF per chat, plus text "history" files | Upload the history files to a project named **History from old account**. |
| claude.ai projects | Instructions + knowledge files per project | Guided: copy instructions, drag in files. |
| claude.ai memory + your working style | `CONTEXT.md` and `MEMORY_IMPORT.txt` | Copy-paste into the new account's memory settings. |
| Artifacts | Source file + PDF each | Kept in the archive (PDF/HTML). |

Open `START_HERE.html` in the unpacked archive to browse everything.

## The honest limits

- **claude.ai has no import API.** Chats can't appear in the new account's sidebar as if they were made there, and projects can't be created by an app. Carryover gets as close as possible: projects take two clicks each, and your whole chat history becomes searchable project knowledge.
- **claude.ai data comes from the official export.** Carryover opens **Settings → Privacy → Export data** in the old account's window; the link arrives by email and you paste it into Carryover. Carryover doesn't read claude.ai on its own.
- **Artifacts** come from your chats (in the export), from Claude Code sessions, and from whatever you save in step A3: downloads from the old account's window, "Save shown page as PDF", or a folder of files you already have. Artifacts you don't save there may be missing from the official export.
- **Sign-in is yours.** Carryover never stores, reads or copies passwords or tokens. Claude Code's login file (`.credentials.json`) and account identity in `~/.claude.json` are never exported.

## Privacy

The zip contains your full history. Treat it like a password file. Share the **app** with your team, never your zip. API keys and tokens are stripped from settings and MCP config files by default. Text you pasted into chats is not scrubbed.

## Install (for the team)

1. Download `Carryover-x.y.z-universal.dmg` (works on Apple Silicon and Intel Macs, macOS 12+).
2. Open it and drag **Carryover** into **Applications**.
3. Open Carryover. The app is not signed with a paid Apple Developer certificate, so the first time macOS blocks it:
   - macOS 15 and later: click **Done**, open **System Settings → Privacy & Security**, scroll down, click **Open Anyway**, and confirm.
   - Older macOS: right-click Carryover in Applications, choose **Open**, then **Open**.
   - If macOS says the app "is damaged", run `xattr -dr com.apple.quarantine /Applications/Carryover.app` in Terminal.

   The same steps are in the .dmg as `If macOS blocks Carryover.txt`.

Windows: run `Carryover-x.y.z-win-x64.exe`. If SmartScreen warns, choose **More info → Run anyway**.

## Use it

Open Carryover and follow the steps in the left sidebar. Each step explains what to click, and your progress is saved if you close the app.

- **Sign in with email, not Google.** Google blocks sign-in inside apps ("This browser or app may not be secure"), so Carryover stops the Google button and explains what to do. Type the same address (your Gmail address if you signed up with Google) and click **Continue with email**; it works for every Claude account. If Claude's email asks you to click a button, don't click it: right-click it, choose **Copy Link**, and paste it into Carryover's **Paste the sign-in link** box so the sign-in lands in Carryover's window, not your normal browser.
- Downloads you make in the **old** account's window (the data export, and any artifact you download as PDF or Word) are saved automatically into `~/Documents/Claude Migration/`.
- Doing Part A and Part B on different Macs works: send yourself the zip privately.

Restoring twice is safe. Anything Carryover changes is backed up to `~/.claude/backups/carryover-<time>/`. Files that differ are saved next to yours as `*.from-old-account`.

## Develop

```bash
npm install
npm start          # run the app
npm test           # logic tests (Node only)
npm run selftest   # full export + import with real PDF rendering in Electron
npm run dist:mac   # build the universal .dmg (on a Mac)
npm run dist:mac:arm64   # quicker Apple Silicon-only .dmg
npm run dist:win   # build .exe  (on Windows, or let CI do it)
```

Every push to `main` makes GitHub Actions run the tests, the Electron self-test and build the `.dmg` and `.exe` (download them from the run's artifacts). Pushing a tag like `v1.1.1` also attaches them to a GitHub release.

To remove the macOS warning for everyone, sign and notarize with an Apple Developer ID ($99/year): add the certificate and Apple ID secrets to the repository (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`), and set `mac.identity` back to automatic and `mac.notarize` to `true` in `package.json`.

### Layout

```
main.js        guide window, old/new account windows (separate sign-ins), downloads, PDF printing
preload.js     the small API the UI may call
lib/export.js  builds the bundle
lib/import.js  unpacks and restores, with backups and path rewriting
lib/render.js  HTML for chats, sessions and artifacts
lib/util.js    file helpers and secret redaction
ui/            one HTML page, no framework
scripts/       test fixture, smoke test, ad-hoc signing hook
build/         app icon, .dmg help text
```

Three runtime dependencies: `archiver` (zip), `extract-zip` (unzip), `marked` (Markdown).

### Bundle format (`carryover/1`)

```
Claude Migration/
  START_HERE.html  CONTEXT.md  MEMORY_IMPORT.txt  START_HERE_CLAUDE_CODE_PROMPT.md  manifest.json
  claude-code/home/…            copy of ~/.claude (allow-list)
  claude-code/project-files/…   CLAUDE.md, .claude/, .mcp.json from each project folder
  claude-code/mcp/…             MCP servers from ~/.claude.json
  claude-desktop/…              claude_desktop_config.json
  claude-ai/raw-export/…        the official export, untouched
  claude-ai/chats/…             HTML + PDF per chat
  claude-ai/projects/<name>/    INSTRUCTIONS.md, ABOUT.md, knowledge/
  transcripts/claude-code/…     HTML + PDF per session
  artifacts/<source>/…          source + PDF per artifact
  upload-to-new-account/…       chat and code history as text, sized for project knowledge
```
