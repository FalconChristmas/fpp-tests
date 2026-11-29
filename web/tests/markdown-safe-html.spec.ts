import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// MarkdownToSafeHtml() (js/fpp.js) is how about.php and plugins.php show a
// release body from GitHub: text anyone with a release to publish wrote, put
// into the page as HTML.  ui-page-behavior.spec.ts checks a javascript: link,
// a raw <img onerror> and a slow pattern; these are the rest of what it
// renders, each with markup in it that must come out as text: bare URLs,
// code spans and fences, HTML comments, nested lists, quotes, rules and a
// table cell with an escaped pipe.

interface Rendered {
  html: string;
  // Every element, as tag plus any attribute that isn't href/target/rel/class.
  tags: string[];
  odd: string[];
  hrefs: (string | null)[];
  text: string;
}

async function render(page: Page, md: string): Promise<Rendered> {
  return page.evaluate((src) => {
    const html = (window as any).MarkdownToSafeHtml(src) as string;
    const d = document.createElement('div');
    d.innerHTML = html;
    const all = [...d.querySelectorAll('*')];
    return {
      html,
      tags: all.map((e) => e.tagName.toLowerCase()),
      odd: all.flatMap((e) => [...e.attributes].map((a) => a.name)
        .filter((n) => !['href', 'target', 'rel', 'class'].includes(n))
        .map((n) => `${e.tagName.toLowerCase()}[${n}]`)),
      hrefs: [...d.querySelectorAll('a')].map((a) => a.getAttribute('href')),
      text: d.textContent ?? '',
    };
  }, md);
}

// Nothing a release body can carry runs or loads: no element beyond the
// ones Markdown makes, no attribute beyond a link's.
function onlySafeMarkup(r: Rendered) {
  const allowed = ['p', 'br', 'a', 'strong', 'em', 'code', 'pre', 'ul', 'ol', 'li', 'blockquote', 'hr',
    'table', 'thead', 'tbody', 'tr', 'th', 'td', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'del'];
  expect(r.tags.filter((t) => !allowed.includes(t)), r.html).toEqual([]);
  expect(r.odd, r.html).toEqual([]);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/index.php');
  await page.waitForFunction(() => typeof (window as any).MarkdownToSafeHtml === 'function');
});

test('a bare URL is linked without its trailing punctuation, keeps a ( ) of its own, and only http(s) is linked', async ({ page }) => {
  const r = await render(page,
    'see https://example.com/a_(b)). and https://x.org/p, javascript:alert(1) http://[bad');
  onlySafeMarkup(r);
  expect(r.hrefs).toEqual(['https://example.com/a_(b)', 'https://x.org/p']);
  // What isn't part of a URL is still there, as text.
  expect(r.text).toBe('see https://example.com/a_(b)). and https://x.org/p, javascript:alert(1) http://[bad');
  const links = await page.evaluate((h) => {
    const d = document.createElement('div');
    d.innerHTML = h;
    return [...d.querySelectorAll('a')].map((a) => [a.target, a.rel]);
  }, r.html);
  expect(links, 'a release link opens apart from the player page').toEqual([
    ['_blank', 'noopener noreferrer'], ['_blank', 'noopener noreferrer']]);
});

test('a link whose URL tries to close its quote stops at the quote, and the rest is text', async ({ page }) => {
  const r = await render(page, '[t](https://e.com/" onmouseover="alert(1))');
  onlySafeMarkup(r);
  expect(r.hrefs).toEqual(['https://e.com/']);
  expect(r.text).toContain('" onmouseover="alert(1))');
});

test('a code span and a fenced block show markup as text, and Markdown inside a fence stays as written', async ({ page }) => {
  const span = await render(page, 'inline `<script>alert(1)</script>` here');
  onlySafeMarkup(span);
  expect(span.tags).toEqual(['p', 'code']);
  expect(span.text).toBe('inline <script>alert(1)</script> here');

  const fence = await render(page, '```\n<script>alert(1)</script>\n**not bold**\n```\nafter');
  onlySafeMarkup(fence);
  expect(fence.tags).toEqual(['pre', 'code', 'p']);
  expect(fence.text).toBe('<script>alert(1)</script>\n**not bold**after');

  // A fence that is never closed runs to the end, still as text.
  const open = await render(page, 'before\n~~~\n<img src=x onerror=alert(1)>');
  onlySafeMarkup(open);
  expect(open.text).toContain('<img src=x onerror=alert(1)>');
});

test('an HTML comment is left out, on one line or over several, with any markup inside it', async ({ page }) => {
  const r = await render(page, 'a <!-- hidden <script>x</script> --> b\n<!--\nmulti <img src=x onerror=1>\n-->\nc');
  onlySafeMarkup(r);
  expect(r.text).toBe('a  bc');
  expect(r.html).not.toContain('hidden');
  expect(r.html).not.toContain('multi');

  // A comment that never closes hides the rest, rather than showing it raw.
  const open = await render(page, 'shown\n\n<!-- never closed\n<b>x</b>');
  onlySafeMarkup(open);
  expect(open.text).toBe('shown');
});

test('nested and numbered lists, a quote and a rule keep their shape, with markup in them as text', async ({ page }) => {
  const lists = await render(page, '- a\n  - b\n    - c\n- d\n\n1. one\n2. two');
  onlySafeMarkup(lists);
  expect(lists.html).toBe('<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li><li>d</li></ul>'
    + '<ol><li>one</li><li>two</li></ol>');

  const quote = await render(page, '> quoted <b>x</b>\n> more\n\n---\n\npara');
  onlySafeMarkup(quote);
  expect(quote.tags).toEqual(['blockquote', 'br', 'hr', 'p']);
  expect(quote.text).toBe('quoted <b>x</b>morepara');
});

test('an escaped pipe stays in its table cell', async ({ page }) => {
  const r = await render(page, '| a | b |\n|---|---|\n| x \\| y | <i>z</i> |');
  onlySafeMarkup(r);
  const cells = await page.evaluate((h) => {
    const d = document.createElement('div');
    d.innerHTML = h;
    return [...d.querySelectorAll('td')].map((c) => c.textContent);
  }, r.html);
  expect(cells).toEqual(['x | y', '<i>z</i>']);
});
