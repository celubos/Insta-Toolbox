import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

test('the Windows installer installs in one step for the signed-in user and opens the app', () => {
  const nsis = packageJson.build.nsis;
  assert.equal(nsis.oneClick, true);
  assert.equal(nsis.perMachine, false, 'no administrator prompt; updates install without one');
  assert.equal(nsis.runAfterFinish, true);
  assert.equal(nsis.allowToChangeInstallationDirectory, undefined, 'one-click installers ask nothing');
  assert.equal(nsis.deleteAppDataOnUninstall, false, 'uninstalling keeps Watch history');
  assert.equal(nsis.differentialPackage, false, 'no blockmaps: the release checksum gate bans them');
});
