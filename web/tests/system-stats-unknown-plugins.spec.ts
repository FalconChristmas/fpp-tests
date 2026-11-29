import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// The health check's Unknown Plugins row (scripts/healthCheckSSE, shown on
// System Stats): a short count for its message, and each plugin on a line of
// its own in the details, with its clone URL.

test.skip(!container, 'seeds settings and a plugin inside the run-web.sh container');

const MEDIA = '/home/fpp/media';

test('the Unknown Plugins row counts the plugins and lists each in its details', async ({ request }) => {
  // Regression: 7bb13ecdd.  The message was every plugin joined into one
  // line ("Installed: a (since removed), b, ..."), which wrapped badly, and
  // the details didn't name them at all.
  test.setTimeout(300_000);
  inPlayer('sh', '-c', `mkdir -p ${MEDIA}/plugins/fpp-tests-here &&
    echo '{"name":"fpp-tests-here","repoName":"fpp-tests-here"}' > ${MEDIA}/plugins/fpp-tests-here/pluginInfo.json &&
    printf '%s\\n' 'PluginUnknownEverInstalled = "1"' \\
      'PluginUnknownRepos = "fpp-tests-gone|https://example.invalid/gone.git,fpp-tests-here|https://example.invalid/here.git,fpp-tests-old|https://example.invalid/old.git"' >> ${MEDIA}/settings`);
  try {
    const text = await (await request.get(`/healthCheckSSE.php?timestamp=${Math.floor(Date.now() / 1000)}`,
      { timeout: 240_000 })).text();
    const events = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    const row = events.find((e) => e.id === 'pluginunknown');
    expect(row, text.slice(-2000)).toBeDefined();
    expect(row.status).toBe('fail');
    expect(row.message).toBe('1 installed, 2 since removed');
    expect(row.details.slice(0, 3)).toEqual([
      'fpp-tests-gone - removed - https://example.invalid/gone.git',
      'fpp-tests-here - installed - https://example.invalid/here.git',
      'fpp-tests-old - removed - https://example.invalid/old.git',
    ]);
  } finally {
    inPlayer('sh', '-c', `rm -rf ${MEDIA}/plugins/fpp-tests-here; sed -i '/^PluginUnknown/d' ${MEDIA}/settings`);
  }
});
