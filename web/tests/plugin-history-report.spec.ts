import { test, expect } from './fixtures';
import { container } from './container';
import { CONFIG, HISTORY, MEDIA, PLUGINS, PluginRepo, clonePlugin, sh, writeFile } from './plugin-backfill';
import { keepingFile } from './privacy-helpers';

// What Help > Troubleshooting Commands > Plugins prints from the plugin
// install history: the report itself, the shorter form a Diagnostic Report
// gets, and what plugins that are gone have left behind.  The history is
// written by the test, in the form www/common/pluginhistory.inc.php
// describes.  (That FPP writes it: plugin-history.spec.ts.)

test.skip(!container, 'reads the plugin history inside the run-web.sh container');

const report = (arg = '') => sh(`php /opt/fpp/scripts/plugin_history.php ${arg}`);

// The report's lines, each split into its columns, with its times (which are
// in the player's time zone) replaced by WHEN.
function rowsOf(out: string): string[][] {
  return out.split('\n').map((l) => l.trim().replace(/\b\d{1,2} [A-Z][a-z]{2} 2026 \d\d:\d\d\b/g, 'WHEN').split(/\s{2,}/));
}

// The rows under the line that starts with $heading, up to the next blank one.
function under(out: string, heading: string): string[][] {
  const rows = rowsOf(out);
  const at = rows.findIndex((r) => r.join('  ').startsWith(heading));
  expect(at, `no "${heading}" in:\n${out}`).toBeGreaterThanOrEqual(0);
  const end = rows.findIndex((r, i) => i > at && r.join('') === '');
  return rows.slice(at + 1, end < 0 ? undefined : end);
}

const history = (events: Record<string, unknown>[]) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';
// A plugin's directory, as something other than the Plugin Manager left it.
const putPlugin = (name: string) => writeFile(`${PLUGINS}/${name}/pluginInfo.json`, JSON.stringify({ name, repoName: name }));
const A1 = 'a'.repeat(40);
const B2 = 'b'.repeat(40);

test('the install history says what was done to each plugin, what went wrong, and what became of it', async () => {
  const p = (n: string) => `fpp-tests-hrep-${n}`;
  const repo = new PluginRepo(p('cloned'));
  const at = (day: number) => `2026-01-${String(day).padStart(2, '0')}T12:00:00+00:00`;
  const v9 = { fppVersion: '9.0' };
  const v10 = { fppVersion: '10.0' };
  const events = [
    { at: at(1), action: 'install', plugin: p('main'), sha: A1, source: 'listed', srcURL: 'https://git.fpp-tests.invalid/main.git', ...v9,
      packages: { added: ['fpp-tests-lib:all 1.2', 'fpp-tests-lib2 2.0'], removed: ['fpp-tests-old'] } },
    { at: at(2), action: 'upgrade', plugin: p('main'), fromSha: A1, sha: B2, scriptFailed: true, ...v10 },
    { at: at(3), action: 'upgrade', plugin: p('main'), fromSha: B2, sha: B2, dependencyFailed: true, ...v10 },
    { at: at(4), action: 'uninstall', plugin: p('main'), sha: B2, reinstall: true, ...v10,
      fppPackages: { unknown: true }, packages: { removed: ['fpp-tests-lib2'] } },
    { at: at(4), action: 'install', plugin: p('main'), sha: B2, source: 'official', dependency: true, ...v10 },
    { at: at(5), action: 'install', plugin: p('refused'), sha: A1, failed: 'dependencies', ...v10 },
    { at: at(5), action: 'install', plugin: p('vanished'), sha: A1, source: 'unknown', ...v10 },
    { at: at(6), action: 'uninstall', plugin: p('stuck'), sha: A1, scriptFailed: true, ...v10 },
    { at: at(6), action: 'deleted', plugin: p('reset'), sha: A1, ...v10 },
    { at: at(7), action: 'copied', plugin: '', modes: ['Plugins'], direction: 'FROMUSB', ...v10 },
    { at: at(7), action: 'copied', plugin: '', modes: ['All'], direction: 'FROMREMOTE', ...v10 },
  ];
  await keepingFile(HISTORY, async () => {
    try {
      for (const n of ['main', 'stuck', 'byhand']) putPlugin(p(n));
      repo.init();
      clonePlugin(repo);
      // A line a power cut left half written, and one after the NULs of another.
      writeFile(HISTORY, `${history(events.slice(0, 1))}{"at":"2026-01-01T1\n\0\0\0${history(events.slice(1))}`);
      const out = report();
      const rows = rowsOf(out);

      expect(under(out, 'On FPP 9.0:'), out).toEqual([
        ['WHEN', 'Installed', p('main'), 'aaaaaaaa', 'plugin list, packages changed:'],
        ['from https://git.fpp-tests.invalid/main.git'],
        ['while its script ran:'],
        ['removed', 'fpp-tests-old'],
        ['installed', 'fpp-tests-lib', '1.2'],
        ['fpp-tests-lib2', '2.0'],
      ]);
      expect(under(out, 'On FPP 10.0:'), out).toEqual([
        ['WHEN', 'Updated', p('main'), 'bbbbbbbb', 'from aaaaaaaa, its script FAILED'],
      ]);
      expect(rows).toContainEqual(['WHEN', 'Updated', p('main'), 'bbbbbbbb', 'its dependencies could not be installed, so its script did not run']);
      // An uninstall's script runs before FPP's own part: so do their rows.
      const gone = rows.findIndex((r) => r[1] === 'Removed' && r[2] === p('main'));
      expect(rows.slice(gone, gone + 6), out).toEqual([
        ['WHEN', 'Removed', p('main'), 'bbbbbbbb', 'part of a reinstall, packages changed:'],
        ['while its script ran:'],
        ['removed', 'fpp-tests-lib2'],
        ['while FPP handled its dependencies:'],
        ['(could not tell: the package list could not be read)'],
        ['WHEN', 'Installed', p('main'), 'bbbbbbbb', 'official, as a dependency'],
      ]);
      expect(rows).toContainEqual(['WHEN', 'Not installed', p('refused'), 'aaaaaaaa', 'a required dependency could not be installed']);
      expect(rows).toContainEqual(['WHEN', 'Installed', p('vanished'), 'aaaaaaaa', 'not on plugin list']);
      expect(rows).toContainEqual(['WHEN', 'Deleted', p('reset'), 'aaaaaaaa', 'by a settings reset (its uninstall script did not run)']);
      expect(rows).toContainEqual(['WHEN', 'Copy Settings restored "Plugins" from USB storage: plugins may have changed outside the Plugin Manager']);
      expect(rows).toContainEqual(['WHEN', 'Copy Settings restored "All" from another player: the entries above came with it and may describe another player']);

      const now = under(out, 'Installed now:').map((r) => r[0]);
      expect(now).toEqual(expect.arrayContaining([p('main'), p('stuck'), p('byhand'), repo.name]));
      const unrecorded = under(out, 'Installed with no record in this history');
      expect(unrecorded).toContainEqual([p('byhand'), '(not a git checkout)']);
      const cloned = unrecorded.find((r) => r[0] === repo.name)!.join('  ');
      expect(cloned).toContain(repo.head().slice(0, 8));
      expect(cloned).toContain(`from ${repo.url}`);
      expect(unrecorded.map((r) => r[0])).not.toContain(p('main'));
      expect(under(out, 'Still installed after an uninstall that failed:')).toEqual([[p('stuck'), 'WHEN']]);
      expect(under(out, 'Removed since the history began:')).toEqual([
        [p('refused'), 'WHEN', 'its install failed then'],
        [p('reset'), 'WHEN'],
        [p('vanished'), 'WHEN', 'removed without a record; last seen then'],
      ]);
    } finally {
      repo.remove();
      sh(`rm -rf ${['main', 'stuck', 'byhand'].map((n) => `${PLUGINS}/${p(n)}`).join(' ')}`);
    }
  });
});

test("a Diagnostic Report's plugin history is the last 100 events, with no addresses and long package lists cut", async () => {
  const name = (n: number) => `fpp-tests-hsum-${n}`;
  const events: Record<string, unknown>[] = Array.from({ length: 150 }, (_, i) => ({
    at: '2026-01-01T12:00:00+00:00', action: 'install', plugin: name(i + 1), sha: A1, fppVersion: '10.0',
    srcURL: `https://git.fpp-tests.invalid/${i + 1}.git`,
  }));
  events[149].packages = { added: Array.from({ length: 40 }, (_, i) => `fpp-tests-pkg${i + 1}`), addedCount: 45 };
  const shown = (out: string) => rowsOf(out).filter((r) => r[1] === 'Installed').map((r) => r[2]);
  const packages = (out: string) => (out.match(/fpp-tests-pkg\d+/g) || []).length;
  await keepingFile(HISTORY, async () => {
    writeFile(HISTORY, history(events));
    const summary = report('--summary');
    expect(summary).toContain('Plugin install history: the last 100 events only, of 150 in all, oldest first.');
    expect(shown(summary)).toEqual(events.slice(50).map((e) => e.plugin));
    expect(summary).not.toContain('git.fpp-tests.invalid');
    expect(packages(summary)).toBe(30);
    expect(summary).toContain('... and 15 more');
    // What became of them is still told for every one.
    expect(under(summary, 'Removed since the history began:').map((r) => r[0])).toHaveLength(150);

    const full = report();
    expect(shown(full)).toEqual(events.map((e) => e.plugin));
    expect(full).toContain('from https://git.fpp-tests.invalid/1.git');
    expect(packages(full)).toBe(40);
    expect(full).toContain('... and 5 more');

    sh(`rm -f ${HISTORY}`);
    expect(report()).toContain('No plugin install history yet.');
    const bad = sh('php /opt/fpp/scripts/plugin_history.php --all 2>&1; echo "exit $?"');
    expect(bad).toContain('Usage: plugin_history.php [--summary | --leftovers]');
    expect(bad).toContain('exit 1');
  });
});

test('the leftovers report names the settings, data and packages of plugins that are gone, and no others', async () => {
  const here = 'fpp-tests-left-here';
  const gone = 'fpp-tests-left-gone';
  const packages = `${CONFIG}/userpackages.json`;
  const orphaned = [`${CONFIG}/plugin.${gone}`, `${MEDIA}/plugindata/${gone}-data.json`];
  const owned = [`${CONFIG}/plugin.${here}`, `${CONFIG}/plugin.${here}.json`, `${MEDIA}/plugindata/${here}-log`, `${MEDIA}/plugindata/${here}_db`];
  await keepingFile(packages, async () => {
    try {
      putPlugin(here);
      for (const f of [...orphaned, ...owned]) writeFile(f, 'fpp-tests\n');
      sh(`touch -d '2025-03-04 12:00' ${orphaned.join(' ')}`);
      writeFile(packages, JSON.stringify([
        'fpp-tests-by-user',
        { package: 'bash', requestedBy: [gone] },
        { package: 'fpp-tests-nopkg', requestedBy: [gone, here, 'user'], preinstalled: true },
        { package: 'fpp-tests-kept', requestedBy: [here] },
      ]));
      const out = report('--leftovers');
      const rows = rowsOf(out);
      expect(out).toContain('Settings and data on this player for plugins that are not installed:');
      expect(rows).toContainEqual([`config/plugin.${gone}`, 'changed 4 Mar 2025']);
      expect(rows).toContainEqual([`plugindata/${gone}-data.json`, 'changed 4 Mar 2025']);
      expect(out, 'the settings or data of an installed plugin are listed').not.toContain(here);
      expect(out).toContain('System packages still claimed for plugins that are not installed (FPP does not remove these):');
      expect(rows).toContainEqual([gone, 'bash, fpp-tests-nopkg (not installed) (was already installed)']);
      expect(out).not.toContain('fpp-tests-kept');
      expect(out).not.toContain('fpp-tests-by-user');

      // Installed again, everything is somebody's.
      putPlugin(gone);
      const after = report('--leftovers');
      expect(after).not.toContain(gone);
      expect(after).toContain('No system packages are still claimed by plugins that are not installed.');
    } finally {
      sh(`rm -rf ${PLUGINS}/${here} ${PLUGINS}/${gone} ${[...orphaned, ...owned].join(' ')}`);
    }
  });
});
