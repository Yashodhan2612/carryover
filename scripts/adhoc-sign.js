'use strict';
// electron-builder afterPack hook. There is no Apple Developer ID here, so the app gets an
// "ad-hoc" signature. Apple Silicon Macs refuse to run apps with no signature at all; ad-hoc
// is enough to run once the person allows it (see "If macOS blocks Carryover.txt").
// For universal builds, sign only the final merged app: signing the per-arch halves first
// makes them differ and breaks the merge.
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const arch = ['ia32', 'x64', 'armv7l', 'arm64', 'universal'][context.arch];
  // Universal builds first pack each arch into "mac-universal-<arch>-temp"; skip those.
  if (/-temp$/.test(path.basename(context.appOutDir))) return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  console.log(`  • ad-hoc signed ${path.basename(app)} (${arch})`);
};
