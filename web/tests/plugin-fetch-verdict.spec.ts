import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// The plugin controller's fetch-failure wording, popularity summary and
// local update verdict are decided from strings and files the Plugin Manager
// hands it.  A driver calls those helpers with the same inputs and checks the
// answers, without reaching the network.

test.skip(!container, 'runs the tree PHP inside the run-web.sh container');

const DIR = '/tmp/fpp-tests-plugin-verdict';
const DRIVER = `${DIR}/driver.php`;

const DRIVER_SRC = `<?php
chdir('/opt/fpp/www/api');
\$skipJSsettings = 1;
require 'controllers/plugin.php';
\$settings['pluginDirectory'] = '${DIR}/plugins';

\$out = array();
foreach (array(
    array('', 124),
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
\$out['localVerdict'] = PluginGitUpdateVerdict('not-installed');
echo json_encode(\$out);
`;

test.beforeAll(() => {
  inPlayer('sh', '-c', `mkdir -p ${DIR}`);
  putFile(DRIVER, DRIVER_SRC);
});
test.afterAll(() => inPlayer('rm', '-rf', DIR));

test('the plugin helpers explain fetch failures, cap popularity counts and judge local plugins', () => {
  const out = JSON.parse(inPlayer('php', DRIVER).trim().split('\n').pop()!);

  expect(out.failure[0]).toContain('did not respond within');
  expect(out.failure[1]).toContain('needs credentials');
  expect(out.failure[2]).toContain('could not be found');
  expect(out.failure[3]).toContain('could not reach the repository host');
  expect(out.failure[4]).toContain('another check was fetching');
  expect(out.failure[5]).toBe('git fetch failed: fatal: unexpected thing');
  expect(out.failure[6]).toBe('git fetch failed');
  expect(out.popularity).toEqual({
    period: 'last365Days', counts: { 'repo/one': 12, 'repo/two': 0 },
  });
  expect(out.badPopularity).toBeNull();
  expect(out.localVerdict[0]).toBeNull();
  expect(out.localVerdict[1]).toContain('not a git checkout');
});
