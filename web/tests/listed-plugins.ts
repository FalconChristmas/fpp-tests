import { MEDIA, exists, readFile, sh, writeFile } from './plugin-backfill';
import { StandIn } from './standin-http';

// The official plugin list as the player itself sees it (for a plugin's
// dependencies, which are looked up there by name): written to the list's
// cache, with each entry's pluginInfo.json on a stand-in web server inside the
// player.   stop() puts the cache back.  (The list the
// Plugins page's browser fetches is plugins-page.ts's.)
export class ListedPlugins {
  private readonly cache: string;
  private before: string | null = null;
  private infos: StandIn;

  // $byName: the name a plugin is listed under -> its pluginInfo.json, or the
  // URL the list gives for it.
  constructor(private readonly byName: Record<string, unknown>) {
    const dir = sh(`test -d ${MEDIA}/cache && echo ${MEDIA}/cache || echo /tmp`).trim();
    this.cache = `${dir}/cache_plugin_list.cache`;
    // Not ::1 port 80: localhost is ::1 too, and the install's own calls to
    // FPP's API there would reach the stand-in instead.
    this.infos = new StandIn('plugin-infos', '127.0.0.1', 8781,
      Object.fromEntries(Object.entries(byName).map(([n, info]) => [`/fpp-tests-info/${n}.json`, { json: info }])));
  }

  start() {
    this.before = exists(this.cache) ? readFile(this.cache) : null;
    writeFile(this.cache, JSON.stringify({
      pluginList: Object.entries(this.byName).map(([n, info]) =>
        [n, typeof info === 'string' ? info : `http://127.0.0.1:8781/fpp-tests-info/${n}.json`, 'Utility']),
    }));
    this.infos.start();
  }

  stop() {
    this.infos.stop();
    if (this.before === null) sh(`rm -f ${this.cache}`);
    else writeFile(this.cache, this.before);
  }
}
