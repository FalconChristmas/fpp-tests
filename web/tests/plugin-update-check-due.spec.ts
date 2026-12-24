import { test, expect } from './fixtures';
import { container } from './container';
import { MEDIA, PluginRepo, clonePlugin, clearPluginSourceSettings, sh, writeFile } from './plugin-backfill';
import { keepingFile } from './privacy-helpers';

// Which plugins a background update check (scripts/plugin_update_check.php,
// no --force) looks at: those whose last answer is old, or was no answer.  A
// time in the future is no answer either: a player without a clock battery
// that once ran with a wrong date would otherwise not check its plugins until
// that date comes.

test.skip(!container, 'installs plugins from repositories inside the run-web.sh container');

const STATE = `${MEDIA}/cache/plugin_updates.json`;
const repos: PluginRepo[] = [];
test.afterEach(() => {
  for (const r of repos.splice(0)) r.remove();
  clearPluginSourceSettings();
});

const check = () => sh('php /opt/fpp/scripts/plugin_update_check.php > /dev/null 2>&1 || true');
const state = () => JSON.parse(sh(`cat ${STATE}`));

test('a background check skips a fresh answer, and does not trust one dated in the future', async () => {
  const names = ['fresh', 'failed', 'old', 'future'].map((n) => `fpp-tests-due-${n}`);
  for (const n of names) {
    const r = new PluginRepo(n);
    repos.push(r);
    r.init();
    clonePlugin(r);
  }
  await keepingFile(STATE, async () => {
    check();
    const now = Math.floor(Date.now() / 1000);
    const at = [now - 600, now - 600, now - 86400, now + 400 * 86400];
    const s = state();
    names.forEach((n, i) => {
      expect(s.plugins[n]?.updates, `${n}: ${JSON.stringify(s.plugins[n])}`).toBe(false);
      s.plugins[n].checkedAt = at[i];
      s.plugins[n].recordedAt = at[i];
    });
    // A check that got no answer 10 minutes ago is not due for another 5.
    s.plugins[names[1]].updates = null;
    s.plugins[names[1]].error = 'fpp-tests';
    writeFile(STATE, JSON.stringify(s));
    check();
    const after = state().plugins;
    expect(after[names[0]].checkedAt, 'a 10 minute old answer was fetched again').toBe(at[0]);
    expect(after[names[1]].checkedAt, 'a 10 minute old failure was tried again').toBe(at[1]);
    expect(after[names[2]].checkedAt, 'a day old answer was not checked again').toBeGreaterThanOrEqual(now);
    expect(after[names[3]].checkedAt, 'an answer from the future was believed').toBeLessThan(now + 86400);

    // With nothing due the last result stands, and a failure is tried again
    // after a quarter of an hour.
    const before = state().sweep;
    check();
    const idle = state().sweep;
    expect([idle.result, idle.message, idle.retryAfter]).toEqual([before.result, before.message, before.retryAfter]);
    const later = state();
    later.plugins[names[1]].checkedAt = now - 1000;
    later.plugins[names[1]].recordedAt = now - 1000;
    writeFile(STATE, JSON.stringify(later));
    check();
    expect(state().plugins[names[1]].updates).toBe(false);
    expect(state().plugins[names[0]].checkedAt).toBe(at[0]);
  });
});
