const { execFileSync } = require('node:child_process');
const path = require('node:path');

module.exports = ({ electronPlatformName, appOutDir, packager }) => {
  if (electronPlatformName !== 'darwin') return;
  const bundle = path.join(appOutDir, `${packager.appInfo.productFilename}.app`);
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', bundle]);
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
};
