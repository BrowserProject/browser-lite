// The servers of a browser test: the page under test (core test host page or demo) and the relay,
// both browser-lite-server on free ports. The relay is another origin than the page, like on a
// real server it only accepts that page as origin.
import fs from 'node:fs';
import { createProfileStore, createRelay } from '@browser-lite/server';
import { serveStatic } from '@browser-lite/server/static';
import { readConfig } from '../../packages/server/dist/cli/config.js';
import { VERBOSE, engineDir } from './env.mjs';
import { frontProxy } from './front-proxy.mjs';
import { serve } from './pages.mjs';
import { startServer, stopProcess, tempDir } from './processes.mjs';
import { coreSite, demoSite } from './site.mjs';

// The demo runs under the default policy of the command, which only allows a relay of its own
// origin. The port of the relay is open, it starts after the page. The host page of the core has an
// inline import map and tests add their own content, so it gets none
const DEMO_CSP = readConfig({}).siteCsp.replace(/connect-src [^;]+/, '$& ws://127.0.0.1:*');

/**
 * Starts page server and relay. app 'core': tests/core/host, app 'demo': apps/demo with the
 * browser profile on the server in a new empty folder (stack.profileDir). allowLocal lets the
 * relay reach local addresses (the test servers); without it, it runs like on the server.
 * A second device is a second Chromium context at the same stack. `front` ({ cacheControl,
 * latency }) puts the proxy of front-proxy.mjs in front of the page server, stack.engineRequests
 * then has the paths of the requests for engine files with their count.
 */
export async function startStack({
  app = 'core',
  token = '',
  allowLocal = true,
  engine = engineDir,
  front = null,
} = {}) {
  const demo = app === 'demo';
  const profileDir = demo ? tempDir('server-profile') : null;
  const site = demo ? demoSite(engine) : coreSite(engine);
  if (!fs.existsSync(site)) throw new Error(`site folder ${site} missing`);
  const page = await startServer({
    SITE_DIR: site,
    SITE_CSP: demo ? DEMO_CSP : 'off',
    ...(profileDir ? { PROFILE_DIR: profileDir } : {}),
  });
  const proxy = front && (await frontProxy(page.port, front));
  const origin = `http://localhost:${proxy?.port ?? page.port}`;
  const relayEnv = {
    RELAY_TOKEN: token,
    RELAY_ALLOWED_ORIGINS: origin,
    ...(allowLocal ? { RELAY_ALLOW_LOCAL: '1' } : {}),
  };
  const relay = await startServer(relayEnv);
  const stack = {
    app,
    token,
    profileDir,
    origin,
    engineRequests: proxy?.requests,
    pageServer: page.child,
    relay: relay.child,
    relayPort: relay.port,
    relayURL: `ws://127.0.0.1:${relay.port}/wisp/`,
    /**
     * Address of the page with this relay and token and more parameters (url, env, log, ...).
     * The demo gets debug=1 (window.blTest, browser.debug, engine test hooks; ?relay= needs it).
     */
    app(params = {}) {
      const query = new URLSearchParams({
        relay: stack.relayURL,
        ...(token ? { token } : {}),
        ...(demo ? { debug: '1' } : {}),
        ...(VERBOSE ? { log: '1' } : {}),
        ...params,
      });
      return `${origin}/?${query}`;
    },
    /** Ends the relay (connections drop) without a new one. */
    async stopRelay() {
      await stopProcess(stack.relay);
    },
    /** The relay fails and comes back on the same port. */
    async restartRelay() {
      await stopProcess(stack.relay);
      stack.relay = (await startServer(relayEnv, { port: stack.relayPort })).child;
    },
  };
  return stack;
}

/**
 * The demo with relay (no token, local addresses allowed) and profile on one origin, like in the
 * container, in this process: with `headers` for every file of the site and `policy` for the
 * relay. `url` ends with /.
 */
export async function serveDemo({ headers = {}, policy = {} } = {}) {
  const site = demoSite(engineDir);
  const relay = createRelay({
    authorize: () => true,
    policy: { allowPrivateAddresses: true, ports: 'any', ...policy },
  });
  const profile = createProfileStore({ dir: tempDir('server-profile'), authorize: () => true });
  const answer = async (req, res) => {
    if (await profile.handle(req, res)) return;
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    if (!(await serveStatic(req, res, site))) res.writeHead(404).end();
  };
  // A page that goes away takes its connection with it in the middle of an answer
  const { server, url } = await serve((req, res) => answer(req, res).catch(() => res.destroy()));
  server.on('upgrade', (req, socket, head) => {
    if (!relay.handleUpgrade(req, socket, head)) socket.destroy();
  });
  return { url };
}
