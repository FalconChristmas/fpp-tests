import { test, expect } from './fixtures';
import { container } from './container';
import { CONFIG, PluginRepo, clearPluginSourceSettings, exists, installPluginStreamed, readFile, sh, uninstallPlugin } from './plugin-backfill';
import { type FakeAptState, aptChanges, fakeAptCalls, fakeAptState, installFakeApt, removeFakeApt } from './fake-apt';

// System packages when apt does not have a good day: an install a power cut
// interrupted, package lists that cannot be fetched, a package that will not
// install, a config file the user changed.  What the Package Manager
// (packagesHelper.php) says, what it leaves installed, and what it records:
// a package recorded but never installed would be installed again on every OS
// upgrade.  apt and dpkg are fake-apt.py.

test.skip(!container, 'installs a fake apt inside the run-web.sh container');
test.describe.configure({ timeout: 240_000 });

const USERPACKAGES = `${CONFIG}/userpackages.json`;
const claims = (): any[] => (exists(USERPACKAGES) ? JSON.parse(readFile(USERPACKAGES)) : []);
const installed = () => Object.keys(fakeAptState().installed).sort();
const TOOL = 'fpp-tests-pkg-tool';
const LIB = 'fpp-tests-pkg-lib';

const repos: PluginRepo[] = [];
test.beforeEach(() => { sh(`rm -f ${USERPACKAGES}`); });
test.afterEach(() => {
  for (const r of repos.splice(0)) r.remove();
  removeFakeApt();
  sh(`rm -f ${USERPACKAGES}`);
  clearPluginSourceSettings();
});

// One run of the Package Manager's helper, with apt as $state has it.
async function helper(request: any, action: string, pkg: string, state?: FakeAptState): Promise<string> {
  if (state) installFakeApt(state);
  const r = await request.post('/packagesHelper.php', { form: { action, package: pkg }, timeout: 120_000 });
  return r.text();
}
// The order in which the tools that change the system ran.
const ran = () => fakeAptCalls().map((c) => c.filter((a) => !a.startsWith('-o') && !/=/.test(a)).join(' '))
  .filter((c) => /^dpkg .*--configure|^apt-get (?!-s)/.test(c)).map((c) => c.replace(/ --force-\S+/g, ''));

for (const [action, state] of [
  ['install', { available: [TOOL] }],
  ['reinstall', { installed: { [TOOL]: {} } }],
] as [string, FakeAptState][]) {
  test(`a package ${action} first finishes one that a power cut interrupted`, async ({ request }) => {
    const out = await helper(request, action, TOOL, { ...state, interrupted: ['fpp-tests-pkg-half'] });
    expect(out).toContain('Finishing interrupted package configuration before continuing...');
    expect(out).toContain('Setting up fpp-tests-pkg-half');
    expect(out).toMatch(/\nCompleted$/);
    expect(ran()).toEqual(['dpkg --configure -a', 'apt-get update',
      `apt-get install ${action === 'reinstall' ? '--reinstall ' : ''}-y ${TOOL}`]);
    expect(installed()).toEqual([TOOL]);

    // The control: with nothing left interrupted, dpkg is not run again.
    const again = await helper(request, 'reinstall', TOOL);
    expect(again).not.toContain('Finishing interrupted');
    expect(again).toMatch(/\nCompleted$/);
  });
}

test('an interrupted install that cannot be finished is named, and the package is not recorded', async ({ request }) => {
  const out = await helper(request, 'install', TOOL, { available: [TOOL], interrupted: ['fpp-tests-pkg-half'], configureFails: true });
  expect(out).toContain("Warning: 'dpkg --configure -a' exited 1; package operations may fail until this is resolved.");
  expect(out).toContain('error processing package fpp-tests-pkg-half');
  expect(out).toContain(`ERROR: failed to install '${TOOL}' (apt exit 100).`);
  expect(out).toMatch(/\nFailed$/);
  expect(claims()).toEqual([]);
});

test('package lists that cannot be fetched at first are fetched again', async ({ request }) => {
  const out = await helper(request, 'install', TOOL, { available: [TOOL], updateFails: 2 });
  expect(out).toContain("Warning: 'apt-get update' failed (attempt 1), retrying...");
  expect(out).toContain("Warning: 'apt-get update' failed (attempt 2), retrying...");
  expect(out).toMatch(/\nCompleted$/);
  expect(ran().filter((c) => c === 'apt-get update')).toHaveLength(3);
  expect(claims()).toEqual([{ package: TOOL, requestedBy: ['user'] }]);
});

test('without package lists nothing is installed or reinstalled', async ({ request }) => {
  const inst = await helper(request, 'install', TOOL, { available: [TOOL], updateFails: 9 });
  expect(inst).toContain(`ERROR: 'apt-get update' did not succeed; not installing '${TOOL}'.\n\nFailed`);
  expect(claims()).toEqual([]);
  expect(installed()).toEqual([]);

  const again = await helper(request, 'reinstall', TOOL, { installed: { [TOOL]: {} }, updateFails: 9 });
  expect(again).toContain(`ERROR: 'apt-get update' did not succeed; not reinstalling '${TOOL}'.\n\nFailed`);
  expect(aptChanges()).toEqual([]);
});

test('a package that fails to install or reinstall is reported and not recorded', async ({ request }) => {
  const out = await helper(request, 'install', TOOL, { available: [TOOL], installFails: [TOOL] });
  expect(out).toContain(`E: Failed to fetch ${TOOL}`);
  expect(out).toContain(`ERROR: failed to install '${TOOL}' (apt exit 100).\n\nFailed`);
  expect(claims()).toEqual([]);

  const again = await helper(request, 'reinstall', TOOL, { installed: { [TOOL]: {} }, installFails: [TOOL] });
  expect(again).toContain(`ERROR: failed to reinstall '${TOOL}' (apt exit 100).\n\nFailed`);
  expect(installed()).toEqual([TOOL]);

  // One apt no longer has (its repository was taken off) is said to be so.
  const gone = await helper(request, 'reinstall', LIB, { installed: { [TOOL]: {} } });
  expect(gone).toContain(`ERROR: no package named '${LIB}' is available; check the name.\n\nFailed`);
  expect(aptChanges()).toEqual([]);
});

test('a package is recorded with the dependencies apt installed for it, and they are removed with it', async ({ request }) => {
  const out = await helper(request, 'install', TOOL, { available: [TOOL, LIB], pulls: { [TOOL]: [LIB] } });
  expect(out).toContain(`Installed '${TOOL}' (with ${LIB}).`);
  expect(claims()).toEqual(expect.arrayContaining([
    { package: TOOL, requestedBy: ['user'] },
    { package: LIB, requestedBy: ['user'], via: [TOOL] },
  ]));
  expect(claims()).toHaveLength(2);
  expect(await helper(request, 'uninstall', TOOL)).toMatch(/\nCompleted$/);
  expect(installed()).toEqual([]);
  expect(claims()).toEqual([]);
});

test('a config file the install kept in the user\'s version is named', async ({ request }) => {
  const out = await helper(request, 'install', TOOL, { available: [TOOL],
    keepsConfig: { [TOOL]: { '/etc/fpp-tests-a.conf': true, '/etc/fpp-tests-b.conf': false } } });
  for (const f of ['a', 'b']) {
    expect(out).toContain(`NOTE: kept your version of /etc/fpp-tests-${f}.conf; ` +
      `the package's version is in /etc/fpp-tests-${f}.conf.dpkg-dist.`);
  }
  expect(out).toMatch(/\nCompleted$/);
});

test('a package whose removal apt cannot work out stays installed, and stays in the list', async ({ request }) => {
  await helper(request, 'install', TOOL, { available: [TOOL] });
  const before = claims();
  expect(before).toHaveLength(1);
  const out = await helper(request, 'uninstall', TOOL, { installed: { [TOOL]: {} }, simulateFails: true });
  expect(out).toContain(`Warning: could not simulate removing ${TOOL}; leaving installed.`);
  expect(out).toMatch(/\nNothing removed$/);
  expect(aptChanges()).toEqual([]);
  expect(claims()).toEqual(before);
});

test('a player without apt says so instead of failing in it', async ({ request }) => {
  installFakeApt({ installed: { [LIB]: {} } });
  const apt = '/usr/bin/apt-get';
  try {
    // What a system FPP runs on that is not a Debian has (Fedora, macOS).
    sh(`mv ${apt} ${apt}.fpp-tests`);
    expect(await helper(request, 'install', TOOL)).toContain(
      `ERROR: cannot install package '${TOOL}' -- this platform does not support system packages.`);
    expect(await helper(request, 'reinstall', LIB)).toContain(
      `ERROR: cannot reinstall package '${LIB}' -- this platform does not support system packages.`);
    expect(aptChanges()).toEqual([]);
    expect(claims()).toEqual([]);
  } finally {
    sh(`mv ${apt}.fpp-tests ${apt}`);
  }
});

test("a plugin's package names that are apt options, removals or patterns are refused", async ({ request }) => {
  // apt-get install would read "bash-" as "remove bash", "*" as a pattern
  // and a leading dash as an option of its own.
  const repo = new PluginRepo('fpp-tests-pkgnames');
  repos.push(repo);
  installFakeApt({ available: [TOOL] });
  for (const bad of ['bash-', '-oDebug::NoLocking=1', 'fpp-tests-pkg-*', `${TOOL}=1.0`]) {
    const info = { dependencies: { packages: [bad] } };
    repo.init(info);
    const out = await installPluginStreamed(request, repo.info(info));
    expect(out).toContain(`ERROR: refusing to install '${bad}': not a valid package name.`);
    expect(repo.installed(), `installed with ${bad}`).toBe(false);
  }
  expect(aptChanges()).toEqual([]);
  // The control: a proper name goes in.
  const good = { dependencies: { packages: [TOOL] } };
  repo.init(good);
  await installPluginStreamed(request, repo.info(good));
  expect(repo.installed()).toBe(true);
  expect(aptChanges()).toEqual([`apt-get install -y ${TOOL}`]);
});

test("another architecture's package is installed for a plugin but never recorded or removed", async ({ request }) => {
  const native = sh('dpkg --print-architecture').trim();
  const foreign = `${TOOL}:${native === 'armhf' ? 'arm64' : 'armhf'}`;
  const repo = new PluginRepo('fpp-tests-pkgarch');
  repos.push(repo);
  const info = { dependencies: { packages: [foreign, `${LIB}:${native}`] } };
  repo.init(info);
  installFakeApt({ available: [TOOL, foreign, LIB, `${LIB}:${native}`] });
  const out = await installPluginStreamed(request, repo.info(info));
  expect(repo.installed(), out).toBe(true);
  expect(aptChanges()).toEqual([`apt-get install -y ${foreign}`, `apt-get install -y ${LIB}:${native}`]);
  expect(claims().filter((c) => c.requestedBy.includes(repo.name)).map((c) => c.package)).toEqual([LIB]);

  // Already there, it is left as it is.
  const again = await request.post(`/api/plugin/${repo.name}/upgrade?stream=true`, { timeout: 120_000 });
  expect(await again.text()).toContain(
    `Package '${foreign}' is already installed; leaving it as it is (another architecture's packages are not tracked).`);
  await uninstallPlugin(request, repo.name);
  expect(installed()).toContain(foreign);
});
