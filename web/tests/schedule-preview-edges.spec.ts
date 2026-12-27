import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { php } from './privacy-helpers';
import { exists } from './settings-file';

// The schedule preview and calendar for schedules a test's fppd cannot be
// put in at will: turned off, not answering, offsets, overlaps that end in
// another order than they began.  schedulePreview.php reads fppd's port; here
// PHP is handed the answer instead.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const at = (hour: number) => 1893456000 + hour * 3600;
type Entry = Record<string, unknown>;
const entry = (extra: Entry = {}): Entry => ({
  startDate: '2030-01-01', startDateInt: 20300101, endDate: '2030-01-01', endDateInt: 20300101,
  startTimeStr: '10:00:00', startTimeOffset: 0, endTimeStr: '12:00:00', endTimeOffset: 0,
  dayStr: 'Everyday', stopTypeStr: 'Graceful', repeat: 0, repeatInterval: 0, ...extra,
});
const item = (id: number, name: string, from: number, to: number, extra: Entry = {}): Entry => ({
  id, command: 'Start Playlist', args: [name], priority: 10 - id, startTime: at(from), endTime: at(to),
  startTimeStr: `start ${from}`, endTimeStr: `end ${to}`, startDateInt: 20300101, endDateInt: 20300101, ...extra,
});
const schedule = (entries: Entry[], items: Entry[], extra: Entry = {}) => ({ schedule: { enabled: 1, entries, items, ...extra } });

// The fragment as PHP prints it, with fppd answering `answer` (null: not at all).
function render(file: string, answer: object | null): string {
  const json = Buffer.from(JSON.stringify(answer)).toString('base64');
  return php(`
class FppdStandIn {
  public $context; private $d; private $at = 0;
  function stream_open($p, $m, $o, &$x) { if ($p !== 'http://localhost:32322/fppd/schedule') return false; $this->d = base64_decode('${json}'); return $this->d !== 'null'; }
  function stream_read($n) { $r = substr($this->d, $this->at, $n); $this->at += strlen($r); return $r; }
  function stream_eof() { return $this->at >= strlen($this->d); }
  function stream_stat() { return array(); }
}
stream_wrapper_unregister('http');
stream_wrapper_register('http', 'FppdStandIn');
include '${file}';
`);
}
const rows = (html: string) => (html.split('<tbody>')[1] ?? '').split('</tbody>')[0].split(/<tr[ >]/).slice(1)
  .map((r) => r.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/^[^>]*>/, '').replace(/\s+/g, ' ').trim());

test('without an answer from fppd the preview says so', () => {
  const html = render('schedulePreview.php', null);
  expect(html).toContain('needs fppd, which is not running or not answering');
  expect(html).not.toContain('Nothing Scheduled');
});

test('a scheduler that is turned off is said so over the preview and the calendar', () => {
  const off = schedule([entry()], [item(0, 'Show', 10, 12)], { enabled: 0 });
  const html = render('schedulePreview.php', off);
  expect(html).toContain('Scheduler is currently disabled.');
  expect(rows(html).join('\n')).toContain('Start Playing - Show');
  expect(render('scheduleCalendar.php', off)).toMatch(/The scheduler is currently\s+(<[^>]*>)?\s*disabled/);

  const on = schedule([entry()], [item(0, 'Show', 10, 12)]);
  expect(render('schedulePreview.php', on)).not.toContain('currently disabled');
  expect(render('scheduleCalendar.php', on)).not.toContain('The scheduler is currently');
});

test("an entry's details give its offsets from sunset, sunrise and the holiday", () => {
  const html = render('schedulePreview.php', schedule([
    entry({ startTimeStr: 'SunSet', startTimeOffset: 30, endTimeStr: 'SunRise', endTimeOffset: -15 }),
    entry({ startDate: 'Christmas', startDateOffset: -1, startDateInt: 1224, endDate: 'NewYears', endDateOffset: 7, endDateInt: 108 }),
  ], [item(0, 'Sun', 1, 2), item(1, 'Holiday', 3, 4, { startDateInt: 20301224, endDateInt: 20310108 }), item(7, 'Gone', 5, 6)]
    .slice(0, 2)));
  const text = html.replace(/&lt;[^&]*&gt;/g, ' ').replace(/\s+/g, ' ');
  expect(text).toContain('Start Time: SunSet +30 minutes');
  expect(text).toMatch(/End Time: SunRise -15 minutes?/);
  expect(text).toMatch(/Start Date: Christmas\S* -1 day /);
  expect(text).toContain('End Date: NewYears +7 days ');
});

test('a playlist that outlives the one it began under keeps its own column', () => {
  // A 10-12, B 11-14, C at 13 back in A's column, and a command while B runs.
  const html = render('schedulePreview.php', schedule([entry(), entry(), entry(), entry()], [
    item(0, 'A', 10, 12), item(1, 'B', 11, 14),
    { ...item(2, '40', 12.5, 12.5), command: 'Volume Set' },
    item(3, 'C', 15, 16),
  ]));
  const text = rows(html).map((r) => r.replace(/^\| /, '')).filter(Boolean);
  expect(text.map((r) => r.replace(/^(start|end) [\d.]+ /, '').replace(/ \(.*/, ''))).toEqual([
    '- Start Playing - A', '- Start Playing - B', '- End Playing - A', '- Volume Set - 40',
    '- End Playing - B', '- Start Playing - C', '- End Playing - C',
  ]);
  // B's bar runs on through the rows after A has ended.
  const bar = (what: string) => rows(html).find((r) => r.includes(what))?.startsWith('| ');
  expect(bar('End Playing - A')).toBe(true);
  expect(bar('Volume Set')).toBe(true);
  expect(bar('Start Playing - C')).toBe(false);
});

test.describe('fppd does not take the command', () => {
  const SOCKET = '/run/fppd/FPPD';
  const ASIDE = `${SOCKET}.fpp-tests`;
  const pid = () => inPlayer('sh', '-c', "ps -C fppd -o pid=,stat= | awk '$2 !~ /^Z/ { print $1; exit }'").trim();

  test('reloading the schedule says fppd did not answer, when it is gone and when it hangs', async ({ request }) => {
    const reload = async () => {
      const r = await request.post('/api/schedule/reload');
      return [r.status(), (await r.json()).Message];
    };
    test.skip(!exists(SOCKET), 'fppd is not running in the player');
    expect(await reload()).toEqual([200, '']);
    inPlayer('mv', SOCKET, ASIDE);
    try {
      expect(await reload()).toEqual([503, 'fppd did not answer']);
    } finally {
      inPlayer('mv', ASIDE, SOCKET);
    }
    const fppd = pid();
    inPlayer('kill', '-STOP', fppd);
    try {
      expect(await reload()).toEqual([503, 'fppd did not answer']);
    } finally {
      inPlayer('kill', '-CONT', fppd);
    }
    await expect.poll(reload).toEqual([200, '']);
    // No reply sockets of the failed ones left behind.
    expect(inPlayer('sh', '-c', 'ls /run/fppd | grep "^FPP\\." || true').trim()).toBe('');
  });
});
