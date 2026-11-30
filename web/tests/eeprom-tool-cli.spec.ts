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

function tool(...args: string[]): string {
  const quoted = args.map((a) => `'${a}'`).join(' ');
  // Some calls are meant to be refused (bad options), so keep their exit status
  // instead of letting docker exec fail the test on a non-zero exit.
  return inPlayer('sh', '-c', `cd ${DIR} && php -d short_open_tag=1 ${TOOL} ${quoted} 2>&1; echo "rc=$?"`);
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
\$out['size'] = \$e->getSize();
\$out['dataLen'] = strlen(\$e->getData());
\$out['names'] = array(\$e->getCapeName(), \$e->getCapeVersion(), \$e->getCapeSerial(), \$e->getDeviceSerial());

\$r = new fppEEPROM();
\$r->setKeyDir("\$D/keys");
\$out['missingRead'] = \$r->read("\$D/no-such-image.bin");
\$r->read("\$D/signed.bin");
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

test('the tool generates, dumps, clones and extracts an image, and explains its options', () => {
  const gen = tool('-n', 'CliCape', '-v', '1.2', '-s', 'SER12345', '-l', 'file', '-d', `${DIR}/src`, '-o', `${DIR}/cli.bin`);
  expect(gen).toContain('Generating EEPROM file:');
  expect(gen).toContain('Cape Name         : CliCape');
  expect(gen).toContain('EEPROM Location: Any');
  expect(gen, 'a directory is packed as a tar.gz file record').toContain('File (Type 2)');
  expect(gen).toContain('tmp/cape-info.tgz');

  const info = tool('-e', `${DIR}/cli.bin`, '-i');
  expect(info).toContain('Dumping info for:');
  expect(info).toContain('Cape Serial #     : SER12345');
  expect(info).toContain('Key Signature     : Unsigned');

  const clone = tool('-e', `${DIR}/cli.bin`, '-s', 'SER99999', '-o', `${DIR}/clone.bin`);
  expect(clone).toContain('Cloning');
  expect(clone).toContain('Cape Serial #     : SER99999');
  const eepromLocation = tool('-n', 'CliCape', '-s', 'SER00000', '-l', 'eeprom', '-o', `${DIR}/eeprom.bin`);
  expect(eepromLocation).toContain('EEPROM Location: EEPROM');

  const extracted = tool('-e', `${DIR}/cli.bin`, '-x', `${DIR}/extracted`);
  expect(extracted).toContain('Extracting files from');
  expect(inPlayer('sh', '-c', `test -s ${DIR}/extracted/tmp/cape-info.tgz && echo yes`).trim()).toBe('yes');

  expect(tool('-h')).toContain('FPP EEPROM Creator');
  expect(tool('-j', 'help')).toContain('Sample JSON Config file Format');
  expect(tool('-o', `${DIR}/noname.bin`)).toContain('Cape Name must be provided');
  expect(tool('-n', 'X', '-d', `${DIR}/no-such-dir`, '-o', `${DIR}/nodir.bin`)).toContain('does not exist');

  putFile(`${DIR}/cfg.json`, JSON.stringify({
    capeName: 'JsonCape', capeVersion: '4.5', capeSerial: 'JSON001',
    location: 'any', outfile: `${DIR}/json.bin`,
  }));
  expect(tool('-j', `${DIR}/cfg.json`)).toContain('Cape Name         : JsonCape');
  expect(tool('-e', `${DIR}/json.bin`, '-i')).toContain('Cape Version      : 4.5');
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
  expect(out.readSize).toBeGreaterThan(58);
  expect(out.missingRead).toBe(0);
  expect(out.missingClone).toBe(0);
  expect(out.missingWrite).toBe(0);

  expect(driver('clone')).toContain("ERROR: You can not change the Cape Serial Number on an EEPROM signed using the 'fp' key.");
});
