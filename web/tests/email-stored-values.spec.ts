import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { MEDIA, exists, putFile, readFile, setSettingInFile, snapshotSettings } from './settings-file';

// Configuring email from what the settings file holds (ApplyEmailConfig(),
// POST /api/email/configure).  update-exim4.conf runs as root and reads the
// server's name as shell, and the addresses go into exim's own tables, so a
// bad value stored by an older FPP or by hand must not reach them; and with
// only an address to send to, the rest has working defaults.  Nothing is
// sent: only the mail system's config files are written.  (No password:
// email-no-auth.spec.ts.)

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const STAGED = `${MEDIA}/exim4`;
const LIVE = '/etc/exim4/update-exim4.conf.conf';
const CHFN = '/usr/local/bin/chfn', CHFN_LOG = '/tmp/fpp-tests-chfn.log';
const MADE = [STAGED, '/etc/exim4', '/etc/aliases', '/etc/email-addresses'];

let restore: () => void = () => {};
let absent: string[] = [];
test.beforeEach(() => {
  restore = snapshotSettings();
  absent = MADE.filter((p) => !exists(p));
  inPlayer('mkdir', '-p', STAGED, '/etc/exim4');
  // The sender's name is the fpp user's full name; there is no such user here.
  putFile(CHFN, `#!/bin/sh\nfor a in "$@"; do echo "$a"; done > ${CHFN_LOG}\n`);
  inPlayer('chmod', '755', CHFN);
  for (const s of ['emailserver', 'emailport', 'emailuser', 'emailpass', 'emailfromuser', 'emailfromtext', 'emailtoemail']) setSettingInFile(s, undefined);
  setSettingInFile('HostName', 'fpp-tests-host');
});
test.afterEach(() => {
  restore();
  inPlayer('rm', '-f', CHFN, CHFN_LOG);
  if (absent.length) inPlayer('rm', '-rf', ...absent);
});

const configure = async (request: APIRequestContext) => expect((await request.post('/api/email/configure')).ok()).toBe(true);

test('with only an address to send to, mail goes through the default server, named for this player', async ({ request }) => {
  setSettingInFile('emailtoemail', 'fpp-tests@example.com');
  await configure(request);
  const conf = readFile(LIVE);
  expect(conf).toContain("dc_smarthost='smtp.gmail.com::587'");
  expect(conf).toContain("dc_other_hostnames='fpp-tests-host'");
  expect(readFile('/etc/aliases')).toContain('fpp: fpp-tests@example.com');
  expect(readFile('/etc/exim4/passwd.client'), 'a login with no user or password').not.toContain('smtp.gmail.com');
});

// The arguments the sender's name was set with.
const chfn = () => readFile(CHFN_LOG).split('\n').slice(0, 3);

test('mail is from the name in the settings', async ({ request }) => {
  setSettingInFile('emailtoemail', 'fpp-tests@example.com');
  setSettingInFile('emailfromtext', 'Our Show');
  await configure(request);
  expect(chfn()).toEqual(['-f', 'Our Show', 'fpp']);
});

test("mail is from this player's name when the settings have none", async ({ request }) => {
  test.fail(true, 'config.php always sets emailfromtext, so ApplyEmailConfig() never gets to its "FPP - <host>" default');
  setSettingInFile('emailtoemail', 'fpp-tests@example.com');
  await configure(request);
  expect(chfn()).toEqual(['-f', 'FPP - fpp-tests-host', 'fpp']);
});

test('a stored value that is not a server or an address changes nothing in the mail system', async ({ request }) => {
  const good = { emailserver: 'relay.example.com', emailport: '25', emailfromuser: 'player@example.com', emailtoemail: 'fpp-tests@example.com' };
  const store = (values: Record<string, string>) => { for (const [k, v] of Object.entries(values)) setSettingInFile(k, v); };
  store(good);
  await configure(request);
  const files = () => [LIVE, '/etc/aliases', '/etc/email-addresses', '/etc/exim4/passwd.client'].map(readFile);
  const before = files();
  expect(before[0]).toContain("dc_smarthost='relay.example.com::25'");

  for (const bad of [
    { emailserver: "other.example.com'; id; '" },
    { emailtoemail: '|/bin/true' },
    { emailtoemail: 'fpp-tests@example.com, /tmp/fpp-tests-mbox' },
    { emailfromuser: 'player@example.com:root' },
  ]) {
    // The port too, so a config written after all shows.
    store({ ...good, emailport: '2525', ...bad });
    await configure(request);
    expect(files(), JSON.stringify(bad)).toEqual(before);
  }
  // The control: the same with nothing wrong is written.
  store({ ...good, emailport: '2525' });
  await configure(request);
  expect(files()[0]).toContain("dc_smarthost='relay.example.com::2525'");

  // No address to send to: email isn't set up, and nothing is changed.
  store({ emailport: '26', emailtoemail: '' });
  await configure(request);
  expect(files()[0]).toContain("dc_smarthost='relay.example.com::2525'");
});
