import { test, expect } from './fixtures';
import { container } from './container';
import { php } from './privacy-helpers';

// Which OS images a board is offered (MatchesDeviceOSImage(), which filters
// GET /api/git/releases/os and the OS upgrade select).  An image for another
// board, or a 64-bit one on a 32-bit board, leaves it unbootable.
// os-image-list.spec.ts has the 64-bit Pi through the page; the player here
// is 64-bit, so the 32-bit boards are asked of the function itself.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const IMAGES = ['Pi-10.5.fppos', 'Pi64-10.5.fppos', 'BBB-10.5.fppos', 'BB64-10.5.fppos', 'Pi-10.5-arm64.fppos',
  'Pi-10.5-armhf.fppos', 'BBB-10.5-armhf.fppos', 'BB64-10.5_aarch64.fppos', 'BBB-10.5.img.zip'];

test('each board is offered the images made for it, and no other board\'s', () => {
  const offered = JSON.parse(php(`
$images = json_decode(stream_get_contents(STDIN), true);
$out = array();
foreach (array(array('Pi', false), array('Pi64', true), array('BBB', false), array('BB64', true)) as $b) {
    $s = array('OSImagePrefix' => $b[0], 'Is64Bit' => $b[1]);
    $out[$b[0]] = array_values(array_filter($images, function ($i) use ($s) { return MatchesDeviceOSImage($i, $s); }));
}
echo json_encode($out);`, JSON.stringify(IMAGES)).trim());
  expect(offered).toEqual({
    Pi: ['Pi-10.5.fppos', 'Pi-10.5-armhf.fppos'],
    Pi64: ['Pi64-10.5.fppos', 'Pi-10.5-arm64.fppos'],
    BBB: ['BBB-10.5.fppos', 'BBB-10.5-armhf.fppos'],
    BB64: ['BB64-10.5.fppos', 'BB64-10.5_aarch64.fppos'],
  });
});
