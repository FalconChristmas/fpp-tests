import { test, expect } from './fixtures';
import { container } from './container';
import { type Fake, phpWithFiles } from './fake-files';

// What www/config.php makes of the computer it runs on: the board's name, the
// logo in the header, the OS images it can take and, by CapeVariant, which
// capes the cape page offers.  The board is made up by answering for the files
// config.php looks in (fake-files.ts).

test.skip(!container, 'runs config.php inside the run-web.sh container');

type Board = { platform: string; model?: string; files?: Record<string, Fake> };
const MODELS = ['/sys/firmware/devicetree/base/model', '/proc/device-tree/model'];

function boards(list: Board[]): any[] {
  return list.map(({ platform, model, files }) => JSON.parse(phpWithFiles({
    '/etc/fpp/platform': `${platform}\n`,
    '/etc/fpp/container': null,
    '/etc/fpp/desktop': null,
    '/dev/mmcblk0': null,
    ...Object.fromEntries(MODELS.map((m) => [m, model === undefined ? null : `${model}\0`])),
    ...files,
  }, `
$skipJSsettings = 1;
$_SERVER['REMOTE_ADDR'] = '192.0.2.1';
chdir('/opt/fpp/www');
require '/opt/fpp/www/config.php';
$r = array();
foreach (array('Platform', 'Variant', 'CapeVariant', 'Logo', 'LogoLink', 'SubPlatform', 'OSImagePrefix', 'BeaglePlatform') as $k) $r[$k] = $settings[$k] ?? null;
$r['logoThere'] = $settings['Logo'] === '' || is_file('/opt/fpp/www/images/' . $settings['Logo']);
echo json_encode($r);`)));
}

test('each Raspberry Pi is known by its model', () => {
  const models: [string, string, string][] = [
    ['Raspberry Pi Model A Rev 2', 'Model A', 'Raspberry_Pi_A.svg'],
    ['Raspberry Pi Model B Rev 2', 'Model B', 'Raspberry_Pi_B.svg'],
    ['Raspberry Pi Model A Plus Rev 1.1', 'Model A+', 'Raspberry_Pi_Aplus.svg'],
    ['Raspberry Pi Model B Plus Rev 1.2', 'Model B+', 'Raspberry_Pi_Bplus.svg'],
    ['Raspberry Pi 2 Model B Rev 1.1', 'Pi 2 Model B', 'Raspberry_Pi_2.svg'],
    ['Raspberry Pi 3 Model B Rev 1.2', 'Pi 3 Model B', 'Raspberry_Pi_3.svg'],
    ['Raspberry Pi 3 Model B Plus Rev 1.3', 'Pi 3 Model B+', 'Raspberry_Pi_3Bplus.svg'],
    ['Raspberry Pi 3 Model A Plus Rev 1.0', 'Pi 3 Model A+', 'Raspberry_Pi_3Aplus.svg'],
    ['Raspberry Pi 4 Model B Rev 1.4', 'Pi 4', 'Raspberry_Pi_4.svg'],
    ['Raspberry Pi Compute Module 4 Rev 1.0', 'Pi 4', 'Raspberry_Pi_4.svg'],
    ['Raspberry Pi 5 Model B Rev 1.0', 'Pi 5', 'Raspberry_Pi_5.svg'],
    ['Raspberry Pi Compute Module 5 Rev 1.0', 'Pi 5', 'Raspberry_Pi_5.svg'],
    ['Raspberry Pi Zero Rev 1.3', 'PiZero', 'Raspberry_Pi_Zero.svg'],
    ['Raspberry Pi Zero W Rev 1.1', 'PiZero W', 'Raspberry_Pi_ZeroW.svg'],
    ['Raspberry Pi Zero 2 W Rev 1.0', 'PiZero 2 W', 'Raspberry_Pi_Zero2W.svg'],
    ['Raspberry Pi Zero 2 Rev 1.0', 'PiZero 2', 'Raspberry_Pi_Zero2.svg'],
    ['V2P-CA15', 'qemu', 'QEMU_Logo.png'],
    ['Raspberry Pi 99', 'UNKNOWN', 'Raspberry_Pi_Logo.svg'],
  ];
  const got = boards(models.map(([model]) => ({ platform: 'Raspberry Pi', model })));
  expect(got.map((b, i) => [models[i][0], b.Variant, b.Logo])).toEqual(models);
  for (const b of got) {
    // The model goes out in system/info: without the file's trailing NUL.
    expect(b).toMatchObject({ Platform: 'Raspberry Pi', CapeVariant: b.Variant, logoThere: true, BeaglePlatform: false });
    expect(b.OSImagePrefix).toMatch(/^Pi(64)?$/);
    expect(b.SubPlatform).not.toContain('\0');
  }
});

test('each Beagle is known by its model, and is offered the capes that fit it', () => {
  const bbb: [string, string, string, string][] = [
    ['TI AM335x BeagleBone Black', 'BeagleBone Black', 'BeagleBone Black', 'beagle_black.svg'],
    ['TI AM335x BeagleBone Black Wireless', 'BeagleBone Black Wireless', 'BeagleBone Black', 'beagle_blackwifi.svg'],
    ['TI AM335x BeagleBone Green', 'BeagleBone Green', 'BeagleBone Black', 'beagle_green.svg'],
    ['TI AM335x BeagleBone Green Wireless', 'BeagleBone Green Wireless', 'BeagleBone Black', 'beagle_greenwifi.svg'],
    ['SanCloud BeagleBone Enhanced', 'SanCloud BeagleBone Enhanced', 'BeagleBone Black', 'beagle_sancloud.svg'],
    // Its own pins, so its own capes; and none for a board nobody knows.
    ['TI AM335x PocketBeagle', 'PocketBeagle', 'PocketBeagle', 'beagle_pocket.svg'],
    ['TI AM335x fpp-tests', 'UNKNOWN', 'UNKNOWN', 'beagle_logo.svg'],
  ];
  const got = boards(bbb.map(([model]) => ({ platform: 'BeagleBone Black', model })));
  expect(got.map((b, i) => [bbb[i][0], b.Variant, b.CapeVariant, b.Logo])).toEqual(bbb);
  for (const b of got) expect(b).toMatchObject({ OSImagePrefix: 'BBB', BeaglePlatform: true, logoThere: true });

  // Both PocketBeagle 2 boards give one model: the one with eMMC is the Industrial.
  const model = 'BeagleBoard.org PocketBeagle2';
  const [plain, industrial] = boards([
    { platform: 'BeagleBone 64', model },
    { platform: 'BeagleBone 64', model, files: { '/dev/mmcblk0': '' } },
  ]);
  const both = { CapeVariant: 'PocketBeagle2', OSImagePrefix: 'BB64', BeaglePlatform: true, logoThere: true };
  expect(plain).toMatchObject({ ...both, Variant: 'PocketBeagle 2', Logo: 'beagle_pocket_2.svg' });
  expect(industrial).toMatchObject({ ...both, Variant: 'PocketBeagle 2 Industrial', Logo: 'beagle_pocket_2i.svg' });
});

test('any other computer is shown with the logo of its board or its system', () => {
  const others: [Board, string, string, string][] = [
    [{ platform: 'Armbian', model: 'Orange Pi Zero' }, 'Armbian', 'Orange Pi Zero', 'orangepi_logo.png'],
    [{ platform: 'Armbian', model: 'Pine64+' }, 'Armbian', 'Pine64+', 'pine64_logo.png'],
    [{ platform: 'Debian', model: 'Hardkernel ODROID-C4' }, 'Debian', 'Hardkernel ODROID-C4', 'odroid_logo.gif'],
    [{ platform: 'Armbian', model: 'Banana Pi BPI-M2' }, 'Armbian', 'Banana Pi BPI-M2', 'debian_logo.svg'],
    [{ platform: 'Armbian', model: 'Radxa ROCK 5B' }, 'Armbian', 'Radxa ROCK 5B', 'debian_logo.svg'],
    [{ platform: 'Debian' }, 'Debian', '', 'debian_logo.svg'],
    [{ platform: 'Ubuntu' }, 'Ubuntu', '', 'ubuntu_logo.png'],
    [{ platform: 'Mint' }, 'Mint', '', 'mint_logo.png'],
    [{ platform: 'Debian', files: { '/etc/fpp/container': '' } }, 'Debian', 'Docker', 'debian_logo.svg'],
    [{ platform: 'Alpine', files: { '/etc/fpp/container': '' } }, 'Docker', 'Alpine', 'debian_logo.svg'],
    [{ platform: 'Fedora' }, 'Fedora', 'Fedora', 'fedora_logo.svg'],
    [{ platform: 'FreeBSD' }, 'FreeBSD', 'FreeBSD', 'freebsd_logo.png'],
    [{ platform: 'ODROID' }, 'ODROID', 'ODROID', 'odroid_logo.gif'],
    [{ platform: 'Pine64' }, 'Pine64', 'Pine64', 'pine64_logo.png'],
    [{ platform: 'PogoPlug' }, 'PogoPlug', 'PogoPlug', 'pogoplug_logo.png'],
    [{ platform: 'CHIP' }, 'CHIP', 'CHIP', 'chip_logo.png'],
    [{ platform: 'qemu' }, 'qemu', 'qemu', 'QEMU_Logo.png'],
    // Not one FPP knows, and one whose platform file is missing: uname's word.
    [{ platform: 'fpp-tests' }, 'fpp-tests', 'fpp-tests', ''],
    [{ platform: '', files: { '/etc/fpp/platform': null } }, 'Linux', 'Linux', 'tux_logo.png'],
  ];
  const got = boards(others.map(([b]) => b));
  expect(got.map((b, i) => [others[i][0], b.Platform, b.Variant, b.Logo])).toEqual(others);
  for (const b of got) {
    expect(b).toMatchObject({ OSImagePrefix: '', logoThere: true });
    expect(b.LogoLink).toMatch(/^(https?:\/\/\S+)?$/);
  }
});
