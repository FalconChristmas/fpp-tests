import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// GET /api/scripts, the list the Run Script command's picker offers.  Before
// fpp 2fc6c2b0f ("fix(api): /api/scripts no longer lists subfolders as script
// names") scripts_list() tested is_dir() on each bare name, which PHP looks
// up in its own working directory, not the scripts folder: a subfolder of
// the scripts folder was listed as a script, and choosing it failed.

test.skip(!container, 'seeds a folder inside the run-web.sh container');

const SCRIPTS = '/home/fpp/media/scripts';
const DIR = 'fpp-tests-scripts-subfolder';
const SCRIPT = 'fpp-tests-scripts-control.sh';

test('a subfolder of the scripts folder is not listed as a script', async ({ request }) => {
  inPlayer('sh', '-c', `mkdir -p ${SCRIPTS}/${DIR} && printf '#!/bin/sh\\necho fpp-tests\\n' > ${SCRIPTS}/${SCRIPT}`);
  try {
    const r = await request.get('/api/scripts');
    expect(r.ok()).toBe(true);
    const list: string[] = await r.json();
    // The control: a real script beside it is listed.
    expect(list).toContain(SCRIPT);
    expect(list, 'the subfolder was listed as a script').not.toContain(DIR);
    expect(list).not.toContain('.');
    expect(list).not.toContain('..');
  } finally {
    inPlayer('sh', '-c', `rmdir ${SCRIPTS}/${DIR}; rm -f ${SCRIPTS}/${SCRIPT}`);
  }
});
