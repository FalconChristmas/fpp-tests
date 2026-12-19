import { test, expect } from './fixtures';
import { container } from './container';
import { settingInFile, setSettingInFile } from './settings-file';

// A deprecated state-changing GET logs a "Deprecated: GET ..." line to
// fppd.log, stamped like fppd's own lines: in the player's TimeZone.
// Regression: fpp a4c473aeb.  The note was written at the end of common.php,
// which config.php includes before it sets PHP's timezone from the settings,
// so on API requests the line was stamped in UTC (10h30 off from fppd's lines
// on an Adelaide player).

test.skip(!container, 'edits the settings file inside the run-web.sh container');

const ZONE = 'Asia/Kolkata'; // UTC+5:30 all year: never the same as UTC

function nowIn(zone: string): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
}

test('a deprecated GET is logged with the time in the player\'s zone', async ({ request }) => {
  const saved = settingInFile('TimeZone');
  setSettingInFile('TimeZone', ZONE);
  try {
    const r = await request.get('/api/playlists/stop');
    // The control: this is still a deprecated GET.
    expect(r.headers()['deprecation'], 'GET /api/playlists/stop is no longer deprecated').toBeTruthy();
    const log = await (await request.get('/api/file/Logs/fppd.log')).text();
    const line = log.split('\n').filter((l) => l.includes('Deprecated: GET /api/playlists/stop')).pop();
    expect(line, 'no Deprecated: GET line in fppd.log').toBeTruthy();
    const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)/.exec(line!);
    expect(m, line).not.toBeNull();
    const stamped = Date.UTC(+m![1], +m![2] - 1, +m![3], +m![4], +m![5], +m![6]);
    const offMinutes = Math.round((stamped - nowIn(ZONE)) / 60_000);
    expect(Math.abs(offMinutes), `stamped ${line!.slice(0, 19)}, ${offMinutes} minutes from ${ZONE}`).toBeLessThan(2);
  } finally {
    setSettingInFile('TimeZone', saved);
  }
});
