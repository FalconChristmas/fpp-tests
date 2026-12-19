import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// The scripts a macOS install runs have to work with what macOS ships: bash
// 3.2 as /bin/bash, BSD sed, and a hostname with no -I.  The player here is
// Linux, with bash 5 and GNU tools, so nothing in this suite runs them the way
// a Mac does; this reads them for the constructs that break there instead.
//
// Regression: scripts/ManageApacheContentPolicy.sh built the CSP in
// associative arrays (bash 4).  Under bash 3.2 every directive name evaluated
// to the index 0, so each Mac install served one directive named "0", which
// the browser ignores: no policy at all.  It also asked hostname -I for the
// LAN addresses and trimmed URLs with GNU sed's \?.  And getSetting
// (scripts/common) trimmed "name = " with sed's \s, so on a Mac every setting
// a script read came back as the whole line.

test.skip(!container, "reads the player's own tree");

const TREE = '/opt/fpp';

// Run on macOS: the CSP generator, and what it and the fppd start/stop
// scripts source.
const SCRIPTS = [
  'scripts/ManageApacheContentPolicy.sh',
  'scripts/common',
  'scripts/functions',
  'scripts/fppd_start',
  'scripts/fppd_stop',
  'scripts/fppd_restart',
];

const RULES: { why: string; match: (code: string) => boolean }[] = [
  { why: 'associative array (bash 4)', match: (c) => /\b(declare|local|typeset)\s+-[a-zA-Z]*A/.test(c) },
  { why: 'readarray/mapfile (bash 4)', match: (c) => /\b(readarray|mapfile)\b/.test(c) },
  { why: 'case conversion (bash 4)', match: (c) => /\$\{[A-Za-z_][A-Za-z_0-9]*(,,|\^\^|,|\^)\}/.test(c) },
  { why: 'nameref (bash 4.3)', match: (c) => /\b(declare|local)\s+-[a-zA-Z]*n\b/.test(c) },
  { why: '&>> or |& (bash 4)', match: (c) => /&>>|\|&/.test(c) },
  { why: 'coproc (bash 4)', match: (c) => /\bcoproc\b/.test(c) },
  { why: 'hostname -I with no fallback (Linux only)', match: (c) => /hostname\s+-I(?!\s*2>\/dev\/null\s*\|\|)/.test(c) },
  // \? and \+ in a basic regex are GNU extensions; BSD sed needs -E for them.
  { why: 'sed \\? or \\+ without -E (GNU only)', match: (c) => /\bsed\b/.test(c) && !/\bsed\s+-[a-zA-Z]*E/.test(c) && /\\[?+]/.test(c) },
  { why: 'sed -r (GNU only)', match: (c) => /\bsed\s+-[a-zA-Z]*r/.test(c) },
  // \s, \S and \w are GNU extensions in both of sed's regex flavours: BSD sed
  // matches nothing with them, even with -E.  [[:space:]] works in both.
  { why: 'sed \\s, \\S or \\w (GNU only)', match: (c) => /\bsed\b/.test(c) && /\\[sSw]/.test(c) },
];

test('the scripts macOS runs use nothing bash 3.2, BSD sed or macOS hostname lacks', async () => {
  const problems: string[] = [];
  let lines = 0;
  for (const script of SCRIPTS) {
    const text = inPlayer('cat', `${TREE}/${script}`);
    text.split('\n').forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      lines++;
      for (const rule of RULES) {
        if (rule.match(line)) problems.push(`${script}:${i + 1}: ${rule.why}: ${line.trim()}`);
      }
    });
  }
  // The scripts must have been read, or this proves nothing.
  expect(lines, 'lines of script read').toBeGreaterThan(500);
  expect(problems).toEqual([]);
});
