import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// The EEPROM tool and its PHP class are used from the command line rather than
// from a page.  Driving them inside the player checks what the tool prints and
// writes, with a stand-in cape image and its own key pair.

test.skip(!container, 'runs the EEPROM tool inside the run-web.sh container');

const DIR = '/tmp/fpp-tests-eeprom';
const TOOL = '/opt/fpp/scripts/generateEEPROM';
const DRIVER = `${DIR}/driver.php`;

function tool(...args: string[]): { out: string; rc: number } {
  const quoted = args.map((a) => `'${a}'`).join(' ');
  // Some calls are meant to be refused (bad options), so keep their exit status
  // instead of letting docker exec fail the test on a non-zero exit.
  const raw = inPlayer('sh', '-c', `cd ${DIR} && php -d short_open_tag=1 ${TOOL} ${quoted} 2>&1; echo "rc=$?"`);
  const m = /rc=(\d+)\s*$/.exec(raw);
  return { out: raw.slice(0, m ? m.index : raw.length), rc: m ? Number(m[1]) : -1 };
}

function driver(mode: string): string {
  return inPlayer('sh', '-c', `cd ${DIR} && php ${DRIVER} ${mode} 2>&1`).trim().split('\n').pop()!;
}

// The class's setters, getters, dumpers, signing and parsing are not all used
// by the CLI.  A driver calls them with a generated key pair and reports the
// results as JSON, like platform-detection.spec.ts's driver does for config.php.
const DRIVER_SRC = `<?php
require '/opt/fpp/www/fppEEPROM.php';
$D = '${DIR}';
$mode = \$argv[1] ?? 'main';

if (\$mode === 'clone') {
    \$e = new fppEEPROM();
    \$e->setKeyDir("\$D/keys");
    ob_start();
    \$e->clone("\$D/fp.bin", "\$D/fp-clone.bin", 'NEW-SERIAL');
    echo trim(ob_get_clean());
    exit;
}

function keyPair(\$dir) {
    \$res = openssl_pkey_new(array('private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA));
    openssl_pkey_export(\$res, \$priv);
    \$pub = openssl_pkey_get_details(\$res)['key'];
    file_put_contents("\$dir/test.pem", \$priv);
    file_put_contents("\$dir/test_pub.pem", \$pub);
}
keyPair("\$D/keys");
keyPair("\$D/wrongkeys");
file_put_contents("\$D/keys/fp.pem", file_get_contents("\$D/keys/test.pem"));
file_put_contents("\$D/keys/fp_pub.pem", file_get_contents("\$D/keys/test_pub.pem"));

\$out = array();
\$e = new fppEEPROM();
\$e->setKeyDir("\$D/keys");
\$e->setSigningKey('test');
\$e->setCapeName('DriverCape');
\$e->setCapeVersion('3.1');
\$e->setCapeSerial('DRIVER001');
\$e->setDeviceSerial(str_repeat('D', 42));
\$out['badLocation'] = \$e->setLocation('nowhere');
\$e->setLocation('file');
\$e->insertFile("\$D/src", 'tmp/cape-info.tgz');
\$e->insertFile("\$D/src/hello.txt", 'plain.txt');
\$e->replaceVariable('unitKey', 'unitValue');
\$e->replaceVariable('plainKey', 'plainValue', false);
\$e->write("\$D/signed.bin");
ob_start(); \$e->dumpInfo(); \$out['info'] = ob_get_clean();

\$r = new fppEEPROM();
\$r->setKeyDir("\$D/keys");
\$out['missingRead'] = \$r->read("\$D/no-such-image.bin");
\$r->read("\$D/signed.bin");
// Read back from the image, so they went through generateData and parseData.
\$out['names'] = array(\$r->getCapeName(), \$r->getCapeVersion(), \$r->getCapeSerial(), \$r->getDeviceSerial());
\$out['fileSize'] = filesize("\$D/signed.bin");
ob_start(); \$r->dumpTable(); \$out['table'] = ob_get_clean();
\$r->extractFiles("\$D/extracted-driver");
\$out['extracted'] = file_get_contents("\$D/extracted-driver/plain.txt");
\$out['extractedTgz'] = filesize("\$D/extracted-driver/tmp/cape-info.tgz");
\$out['signed'] = \$r->checkSignature();
\$out['readSize'] = \$r->getSize();
ob_start(); \$r->dumpInfo(); \$out['signedInfo'] = ob_get_clean();
\$out['variable'] = \$r->getVariable('unitKey');
\$out['setting'] = \$r->getSetting('plainKey');

\$u = new fppEEPROM();
\$u->setKeyDir("\$D/nokeys");
\$u->read("\$D/signed.bin");
\$out['unconfirmed'] = \$u->checkSignature();
ob_start(); \$u->dumpInfo(); \$out['unconfirmedInfo'] = ob_get_clean();

\$w = new fppEEPROM();
\$w->setKeyDir("\$D/wrongkeys");
\$w->read("\$D/signed.bin");
\$out['invalid'] = \$w->checkSignature();
ob_start(); \$w->dumpInfo(); \$out['invalidInfo'] = ob_get_clean();

\$c = new fppEEPROM();
\$out['missingClone'] = \$c->clone("\$D/no-such-image.bin", "\$D/no.bin", 'S');
\$out['missingWrite'] = \$c->write("\$D/no-such-dir/no.bin");

\$fp = new fppEEPROM();
\$fp->setKeyDir("\$D/keys");
\$fp->setSigningKey('fp');
\$fp->setCapeName('FPCape');
\$fp->write("\$D/fp.bin");
echo json_encode(\$out);
`;

test.beforeAll(() => {
  inPlayer('sh', '-c', `rm -rf ${DIR}; mkdir -p ${DIR}/src ${DIR}/keys ${DIR}/wrongkeys ${DIR}/extracted`);
  putFile(`${DIR}/src/hello.txt`, 'hello eeprom\n');
  putFile(DRIVER, DRIVER_SRC);
});
test.afterAll(() => inPlayer('rm', '-rf', DIR));

test('the tool builds, dumps, clones and extracts an image, explains its options and refuses bad ones', () => {
  const cli = `${DIR}/cli.bin`;
  const made = tool('-n', 'CliCape', '-v', '1.2', '-s', 'SER12345', '-l', 'file', '-d', `${DIR}/src`, '-o', cli);
  expect(made.rc, made.out).toBe(0);
  expect(made.out).toContain(`Generating EEPROM file: ${cli}`);
  expect(made.out).toContain('Cape Name         : CliCape');
  expect(made.out).toContain('Cape Version      : 1.2');
  expect(made.out).toContain('Cape Serial #     : SER12345');
  // A 'file' image is written as 'any', so it can also go on an EEPROM.
  expect(made.out).toContain('EEPROM Location: Any');
  expect(made.out).toContain('Name: tmp/cape-info.tgz');

  const info = tool('-e', cli, '-i');
  expect(info.rc, info.out).toBe(0);
  expect(info.out).toContain(`Dumping info for: ${cli}`);
  expect(info.out).toContain('Cape Name         : CliCape');
  expect(info.out).toContain('Cape Serial #     : SER12345');

  const cloned = tool('-e', cli, '-s', 'SER99999', '-o', `${DIR}/clone.bin`);
  expect(cloned.rc, cloned.out).toBe(0);
  expect(cloned.out).toContain(`Cloning ${cli} to ${DIR}/clone.bin and setting serial to SER99999`);
  // The dump that follows is of the clone: same cape, the new serial.
  expect(cloned.out).toContain('Cape Name         : CliCape');
  expect(cloned.out).toContain('Cape Serial #     : SER99999');
  expect(cloned.out).not.toContain('SER12345');

  const inEeprom = tool('-n', 'CliCape', '-s', 'SER00000', '-l', 'eeprom', '-o', `${DIR}/eeprom.bin`);
  expect(inEeprom.rc, inEeprom.out).toBe(0);
  expect(inEeprom.out).toContain('EEPROM Location: EEPROM');

  const extracted = tool('-e', cli, '-x', `${DIR}/extracted`);
  expect(extracted.rc, extracted.out).toBe(0);
  expect(extracted.out).toContain(`- Writing ${DIR}/extracted/tmp/cape-info.tgz`);
  expect(inPlayer('tar', '-xzOf', `${DIR}/extracted/tmp/cape-info.tgz`, './hello.txt'), 'the packed directory comes back out').toBe('hello eeprom\n');

  const help = tool('-h');
  expect(help.rc).toBe(0);
  expect(help.out).toContain('FPP EEPROM Creator');
  const jsonHelp = tool('-j', 'help');
  expect(jsonHelp.rc).toBe(0);
  expect(jsonHelp.out).toContain('Sample JSON Config file Format');

  const noDir = tool('-n', 'X', '-d', `${DIR}/no-such-dir`, '-o', `${DIR}/nodir.bin`);
  expect(noDir.rc, 'a missing -d directory is refused').toBe(1);
  expect(noDir.out).toContain("Directory '" + `${DIR}/no-such-dir' does not exist`);

  putFile(`${DIR}/cfg.json`, JSON.stringify({
    capeName: 'JsonCape', capeVersion: '4.5', capeSerial: 'JSON001',
    location: 'any', outfile: `${DIR}/json.bin`,
  }));
  const fromJson = tool('-j', `${DIR}/cfg.json`);
  expect(fromJson.rc, fromJson.out).toBe(0);
  expect(fromJson.out).toContain('Cape Name         : JsonCape');
  expect(fromJson.out).toContain('Cape Version      : 4.5');
  expect(fromJson.out).toContain('Cape Serial #     : JSON001');
  expect(fromJson.out).toContain('EEPROM Location: Any');
});

test('a missing cape name is refused with exit status 1', () => {
  test.fail(true, 'SanityCheckOptions() calls Usage(), which exits 0 before its exit(1) (FUTURE.md)');
  const noName = tool('-o', `${DIR}/noname.bin`);
  expect(noName.out).toContain('Cape Name must be provided');
  expect(noName.out, 'it is not written').not.toContain('Generating EEPROM file');
  expect(noName.rc).toBe(1);
});

test('the class verifies signatures, reports unconfirmed and invalid ones, and dumps its tables', () => {
  const out = JSON.parse(driver('main'));
  expect(out.badLocation, 'an unknown location is refused').toBe(0);
  expect(out.signed, 'the image was verified with its public key').toBe(1);
  expect(out.signedInfo).toContain('Key Signature     : Signed');
  expect(out.signedInfo).toContain('Signing Key       : test');
  expect(out.signedInfo).toContain('Device Serial #   : DDDD');
  expect(out.unconfirmed, 'no public key in the key directory').toBe(-2);
  expect(out.unconfirmedInfo).toContain('Unconfirmed');
  expect(out.invalid, 'a different public key').toBe(-1);
  expect(out.invalidInfo).toContain('INVALID!');
  expect(out.variable, 'a signed variable round-trips').toEqual(['unitValue']);
  expect(out.setting, 'an unsigned variable round-trips').toBe('plainValue');
  expect(out.names).toEqual(['DriverCape', '3.1', 'DRIVER001', 'D'.repeat(42)]);
  expect(out.table).toContain('<b>Setting</b>');
  expect(out.table).toContain('Setting Value:');
  expect(out.table).toContain('<b>Location</b>');
  expect(out.extracted).toContain('hello eeprom');
  expect(out.extractedTgz, 'the tar.gz record was written back out').toBeGreaterThan(0);
  expect(out.readSize, 'the parsed length is the whole image').toBe(out.fileSize);
  expect(out.missingRead).toBe(0);
  expect(out.missingClone).toBe(0);
  expect(out.missingWrite).toBe(0);

  expect(driver('clone')).toContain("ERROR: You can not change the Cape Serial Number on an EEPROM signed using the 'fp' key.");
});
