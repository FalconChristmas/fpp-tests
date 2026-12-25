import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { SETTINGS, putFile, readFile, settingInFile, setSettingInFile } from './settings-file';

// A settings file the web server's user may not write -- a root shell's edit
// leaves one -- made every save fail until the next boot.  Saving now hands
// the file back to the fpp user first (RepairConfigFileOwnership()), and a
// save that still can't be written is an error, not a "saved".
//
// php-fpm runs as root in the run-web.sh container, and there is no fpp user,
// so this makes one, with the sudo rights it has on a player, and runs PHP as
// it (as config-save-unwritable.spec.ts does as another user).

test.skip(!container, 'adds an fpp user inside the run-web.sh container');

const PORT = 8097, PID = '/tmp/fpp-tests-owner-server.pid', LOG = '/tmp/fpp-tests-owner-server.log';
const SUDOERS = '/etc/sudoers.d/fpp-tests-owner';
const SCRIPT = '/tmp/fpp-tests-owner.php';
const sh = (s: string) => inPlayer('sh', '-c', s);

let before = '';
let owner = '';
let made = false;
test.beforeEach(() => {
  before = readFile(SETTINGS);
  owner = sh(`stat -c '%u:%g %a' ${SETTINGS}`).trim();
  made = sh('id fpp > /dev/null 2>&1 && echo there || echo none').trim() === 'none';
  if (made) sh('useradd --no-create-home --home-dir /nonexistent --shell /bin/sh fpp');
  setSettingInFile('HostDescription', 'fpp-tests-before');
  setSettingInFile('fppTestsOwner', 'keep me');
  sh(`chown 0:0 ${SETTINGS} && chmod 644 ${SETTINGS}`);
  sh(`cd /opt/fpp/www/api && setpriv --reuid=fpp --regid=fpp --clear-groups php -S 127.0.0.1:${PORT} > ${LOG} 2>&1 & echo $! > ${PID}`);
  sh(`for i in $(seq 50); do curl -s -o /dev/null http://127.0.0.1:${PORT}/ && exit 0; sleep 0.1; done; exit 1`);
});
test.afterEach(() => {
  sh(`kill $(cat ${PID}) 2>/dev/null; rm -f ${PID} ${LOG} ${SUDOERS} ${SCRIPT}; true`);
  putFile(SETTINGS, before);
  const [ids, mode] = owner.split(' ');
  sh(`chown ${ids} ${SETTINGS} && chmod ${mode} ${SETTINGS}`);
  // By its pid's end, not by name: userdel refuses a user with a process.
  if (made) sh('for i in $(seq 50); do userdel fpp 2>/dev/null && exit 0; sleep 0.1; done; exit 1');
});

const allowSudo = () => sh(`mkdir -p /etc/sudoers.d && echo 'fpp ALL=(ALL) NOPASSWD: ALL' > ${SUDOERS} && chmod 440 ${SUDOERS}`);

function putSetting(name: string, value: string): { status: number; json: any } {
  const out = inPlayer('curl', '-s', '-w', '\n%{http_code}', '-X', 'PUT', '--data', value,
    `http://127.0.0.1:${PORT}/index.php?uri=/settings/${name}&skipApply=1&skipBackup=1`).trimEnd();
  const nl = out.lastIndexOf('\n');
  return { status: Number(out.slice(nl + 1)), json: JSON.parse(out.slice(0, nl)) };
}

test('a setting saved over a settings file root left behind is written, and the file is fpp\'s again', () => {
  allowSudo();
  expect(sh(`setpriv --reuid=fpp --regid=fpp --clear-groups test -w ${SETTINGS} && echo yes || echo no`).trim(),
    'the control: fpp can write the file already').toBe('no');
  const r = putSetting('HostDescription', 'fpp-tests-after');
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  expect(settingInFile('HostDescription')).toBe('fpp-tests-after');
  expect(settingInFile('fppTestsOwner'), 'another setting was lost').toBe('keep me');
  expect(sh(`stat -c '%U:%G %a' ${SETTINGS}`).trim()).toBe('fpp:fpp 664');
});

test('a setting that cannot be written is a 500, and the saved ones stay', () => {
  // No sudo rights: the file can't be handed back.
  const r = putSetting('HostDescription', 'fpp-tests-after');
  expect(r.status, JSON.stringify(r.json)).toBe(500);
  expect(r.json).toEqual({ status: 'ERROR',
    message: "Unable to save the 'HostDescription' setting.  The settings file is not writable - check the FPP logs." });
  expect(settingInFile('HostDescription')).toBe('fpp-tests-before');
  expect(settingInFile('fppTestsOwner')).toBe('keep me');
});

test('a setting is removed from a settings file root left behind, and only that one', () => {
  // As resetConfig.php does for the PipeWire settings.
  putFile(SCRIPT, "<?php\n$skipJSsettings = 1;\nchdir('/opt/fpp/www');\nrequire_once 'config.php';\nrequire_once 'common.php';\n" +
    "DeleteSettingFromFile('HostDescription');\n");
  const remove = () => sh(`setpriv --reuid=fpp --regid=fpp --clear-groups php ${SCRIPT} 2>&1`);
  remove();
  expect(settingInFile('HostDescription'), 'the control: it could be removed with no repair').toBe('fpp-tests-before');
  allowSudo();
  const out = remove();
  expect(settingInFile('HostDescription'), out).toBeUndefined();
  expect(settingInFile('fppTestsOwner'), 'another setting was lost').toBe('keep me');
  expect(sh(`stat -c '%U:%G %a' ${SETTINGS}`).trim()).toBe('fpp:fpp 664');
});
