import { test, expect } from './fixtures';

// FPP's pages ship jQuery 4, which dropped functions that FPP's own bundled
// plugins and FPP plugins' pages still call; js/jquery4-compat.js puts them
// back.  Each must answer as jQuery 3 did.

test("the functions jQuery 4 dropped answer as jQuery 3's did", async ({ page }) => {
  await page.goto('/index.php');
  const got = await page.evaluate(() => {
    const $ = (window as any).$;
    const who = { name: 'ctx', say(this: any, ...a: unknown[]) { return [this.name, ...a]; } };
    return {
      major: $.fn.jquery.split('.')[0],
      type: [null, undefined, 1, 'a', true, [], {}, new Date(), /x/, () => 0, new Error('x'), Symbol('s')].map((v) => $.type(v)),
      isNumeric: [1, '1', '1.5', '-2', '0x10', '', 'a', '1px', null, NaN, Infinity, [1]].map((v) => $.isNumeric(v)),
      isWindow: [window, {}, null].map((v) => $.isWindow(v)),
      proxyFn: $.proxy(who.say, who, 1)(2),
      proxyName: $.proxy(who, 'say', 'a')('b'),
      proxyNothing: $.proxy('no function', who) === undefined,
      camelCase: $.camelCase('background-color-2x'),
    };
  });
  expect(got.major, 'the control: the page does run jQuery 4').toBe('4');
  expect(got.type).toEqual(['null', 'undefined', 'number', 'string', 'boolean', 'array', 'object', 'date', 'regexp', 'function', 'error', 'symbol']);
  expect(got.isNumeric).toEqual([true, true, true, true, true, false, false, false, false, false, false, false]);
  expect(got.isWindow).toEqual([true, false, false]);
  expect(got.proxyFn).toEqual(['ctx', 1, 2]);
  expect(got.proxyName).toEqual(['ctx', 'a', 'b']);
  expect(got.proxyNothing).toBe(true);
  expect(got.camelCase).toBe('backgroundColor2x');
});

test('the old event functions attach and take off handlers', async ({ page }) => {
  await page.goto('/index.php');
  const log = await page.evaluate(() => {
    const $ = (window as any).$;
    const out: string[] = [];
    const box = $('<div><b></b></div>').appendTo('body');
    const inner = box.find('b');
    const fire = (what: string) => { const n = out.length; inner.trigger('click'); return `${what}: ${out.splice(n).join(' ') || 'nothing'}`; };
    const direct = () => { out.push('direct'); };
    const steps: string[] = [];
    box.bind('click', direct);
    steps.push(fire('bind'));
    box.unbind('click', direct);
    steps.push(fire('unbind'));
    box.delegate('b', 'click', { n: 7 }, (e: any) => { out.push(`delegated ${e.data.n} ${e.currentTarget.tagName}`); });
    steps.push(fire('delegate'));
    box.undelegate('b', 'click');
    steps.push(fire('undelegate'));
    box.delegate('b', 'click', () => { out.push('again'); });
    steps.push(fire('delegate without data'));
    box.undelegate();
    steps.push(fire('undelegate all'));
    box.delegate('b', 'click.fpptests', () => { out.push('named'); });
    steps.push(fire('delegate with a name'));
    box.undelegate('.fpptests');
    steps.push(fire('undelegate by name'));
    box.remove();
    return steps;
  });
  expect(log).toEqual(['bind: direct', 'unbind: nothing', 'delegate: delegated 7 B', 'undelegate: nothing',
    'delegate without data: again', 'undelegate all: nothing',
    'delegate with a name: named', 'undelegate by name: nothing']);
});
