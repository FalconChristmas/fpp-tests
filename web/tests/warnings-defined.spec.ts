import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// Every warning fppd can raise has an entry in www/warnings-definitions.json,
// and the entries and the help pages agree.  The banner (updateWarnings() in
// js/fpp.js) looks a warning's id up there for its group's icon and its help:
// a warning with no entry is still drawn as a link, with the icon
// "fa-undefined", and the link opens an empty box instead of its help page.
//
// Regression: warning 75 (a plugin edited FPP's own files, 346fc79c9) was
// raised and had help/warning-helpers/warning-75.md, but no definition.

test.skip(!container, "reads the player's own tree");

const TREE = '/opt/fpp';

// The ids in fppd's AddWarning(id, ...) and AddWarningTimeout(seconds, id,
// ...) calls, literal or through a named constant.
function raisedIds(): Map<number, string> {
  const calls = inPlayer('sh', '-c',
    `grep -rhoE 'AddWarning(Timeout)?\\([^,()]+(, *[^,()]+)?[,)]?' ${TREE}/src --include='*.cpp' --include='*.h' || true`);
  const consts = inPlayer('sh', '-c',
    `grep -rhoE '(#define +[A-Z0-9_]+ +[0-9]+|[A-Z0-9_]+ *= *[0-9]+;)' ${TREE}/src --include='*.cpp' --include='*.h' || true`);
  const named = new Map<string, number>();
  for (const line of consts.split('\n')) {
    const m = /^(?:#define +)?([A-Z0-9_]+)(?: +| *= *)([0-9]+);?$/.exec(line.trim());
    if (m) named.set(m[1], Number(m[2]));
  }
  const ids = new Map<number, string>();
  for (const line of calls.split('\n')) {
    const m = /^AddWarning(Timeout)?\(([^,()]+)(?:, *([^,()]+))?([,)])?/.exec(line.trim());
    if (!m) continue;
    // AddWarningTimeout(text, seconds) has no id; with one, more follows it.
    if (m[1] && m[4] !== ',') continue;
    // AES67::WARNING_ID_PTP and the like: the constant's own name.
    const arg = (m[1] ? m[3] : m[2])?.trim().split('::').pop();
    if (!arg) continue;
    const id = /^[0-9]+$/.test(arg) ? Number(arg) : named.get(arg);
    if (id !== undefined && id > 0) ids.set(id, line.trim());
  }
  return ids;
}

test('every warning fppd raises is defined, and the definitions and help pages agree', async ({ request }) => {
  const defs = await (await request.get('/warnings-definitions.json')).json();
  const byId = new Map<number, any>(defs.Warnings.map((w: any) => [w.id, w]));
  const groups = Object.keys(defs.WarningGroups);

  const raised = raisedIds();
  // The scan must see fppd's warnings, or it proves nothing.
  expect(raised.size, 'no AddWarning ids found in the tree').toBeGreaterThan(20);
  for (const [id, call] of raised) {
    expect.soft(byId.has(id), `warning ${id} is raised (${call}) but not defined`).toBe(true);
  }

  for (const w of defs.Warnings) {
    expect.soft(groups, `warning ${w.id}'s group`).toContain(w.WarningGroup);
  }

  const pages = inPlayer('sh', '-c', `ls ${TREE}/www/help/warning-helpers`).split('\n')
    .map((f) => /^warning-([0-9]+)\.md$/.exec(f.trim())).filter(Boolean).map((m) => Number(m![1]));
  expect(pages.length).toBeGreaterThan(20);
  for (const id of pages) {
    expect.soft(byId.has(id), `help/warning-helpers/warning-${id}.md has no definition`).toBe(true);
  }
  for (const w of defs.Warnings) {
    if (w.HelpPageType === 'md') {
      expect.soft(pages, `warning ${w.id}'s Markdown help page`).toContain(w.id);
    }
  }
});
