import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// The plugin controller's fetch-failure wording, popularity summary and
// local update verdict are decided from strings and files the Plugin Manager
// hands it.  A driver calls those helpers with the same inputs and checks the
// answers, without reaching the network: the plugins whose update verdict is
// asked for are local git checkouts with a hand-set origin/master.

test.skip(!container, 'runs the tree PHP inside the run-web.sh container');

const DIR = '/tmp/fpp-tests-plugin-verdict';
const DRIVER = `${DIR}/driver.php`;

const DRIVER_SRC = `<?php
chdir('/opt/fpp/www/api');
\$skipJSsettings = 1;
require 'controllers/plugin.php';
\$settings['pluginDirectory'] = '${DIR}/plugins';

\$out = array();
\$out['fetchTimeout'] = PLUGIN_GIT_FETCH_TIMEOUT;
\$out['timedOut'] = array(
    PluginFetchFailureReason(array('partial output'), 124, 45),
    PluginFetchFailureReason('', 137, 30),
    PluginFetchFailureReason('', 124),
);
foreach (array(
    array('fatal: terminal prompts disabled', 128),
    array('Repository not found', 1),
    array('Could not resolve host: example.invalid', 1),
    array('fatal: cannot lock ref', 1),
    array('fatal: unexpected thing', 1),
    array('', 0),
) as \$case) {
    \$out['failure'][] = PluginFetchFailureReason(\$case[0], \$case[1]);
}
\$out['popularity'] = BuildSlimPluginPopularity(array('topPlugins' => array('data' => array(
    'last365Days' => array('repo/one' => 12, 'repo/two' => -3, 'repo/three' => 'not a number'),
))));
\$out['badPopularity'] = BuildSlimPluginPopularity(array('topPlugins' => array('data' => array())));
\$out['verdict'] = array();
foreach (array('not-installed', 'archive', 'behind', 'current', 'unfetched', 'detached') as \$p) {
    \$out['verdict'][\$p] = PluginGitUpdateVerdict(\$p);
}
echo json_encode(\$out);
`;

// Each plugin is a git checkout of master with one or two commits; only
// "behind" has an origin/master its branch has not caught up with.
const PLUGINS = `
set -e
P=${DIR}/plugins
git() { command git -c user.name=t -c user.email=t@t -c init.defaultBranch=master "$@"; }
mkdir -p $P/archive
for p in behind current unfetched detached; do
  git init -q $P/$p
  git -C $P/$p commit -q --allow-empty -m one
done
git -C $P/behind commit -q --allow-empty -m two
git -C $P/behind update-ref refs/remotes/origin/master HEAD
git -C $P/behind reset -q --hard HEAD~1
git -C $P/current update-ref refs/remotes/origin/master HEAD
git -C $P/detached update-ref refs/remotes/origin/master HEAD
git -C $P/detached checkout -q --detach
`;

test.beforeAll(() => {
  inPlayer('sh', '-c', `rm -rf ${DIR} && mkdir -p ${DIR}`);
  putFile(DRIVER, DRIVER_SRC);
  inPlayer('sh', '-c', PLUGINS);
});
test.afterAll(() => inPlayer('rm', '-rf', DIR));

test('the plugin helpers explain fetch failures, cap popularity counts and judge local checkouts', () => {
  const out = JSON.parse(inPlayer('php', DRIVER).trim().split('\n').pop()!);

  expect(out.timedOut).toEqual([
    'the repository did not respond within 45 seconds',
    'the repository did not respond within 30 seconds',
    `the repository did not respond within ${out.fetchTimeout} seconds`,
  ]);
  expect(out.failure[0]).toContain('needs credentials');
  expect(out.failure[1]).toContain('could not be found');
  expect(out.failure[2]).toContain('could not reach the repository host');
  expect(out.failure[3]).toContain('another check was fetching');
  expect(out.failure[4]).toBe('git fetch failed: fatal: unexpected thing');
  expect(out.failure[5]).toBe('git fetch failed');
  expect(out.popularity).toEqual({
    period: 'last365Days', counts: { 'repo/one': 12, 'repo/two': 0 },
  });
  expect(out.badPopularity).toBeNull();
  expect(out.verdict['not-installed']).toEqual([null, 'not a git checkout (installed from an archive?)']);
  expect(out.verdict.archive).toEqual([null, 'not a git checkout (installed from an archive?)']);
  expect(out.verdict.behind, 'origin/master has a commit master lacks').toEqual([true, '']);
  expect(out.verdict.current, 'master is at origin/master').toEqual([false, '']);
  expect(out.verdict.unfetched).toEqual([null, 'no remote-tracking ref for origin/master (never fetched)']);
  expect(out.verdict.detached).toEqual([null, 'not on a branch (detached HEAD)']);
});
