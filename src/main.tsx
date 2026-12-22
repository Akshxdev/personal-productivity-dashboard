import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { startDataWorker } from './worker-boot';
import { restoreWebMcpIfOptedIn } from './webmcp';
import { installPressModality } from './app/pressModality';
import { registerServiceWorker } from './sw-register';
import { RETURNING_KEY, syncHref } from './routes';
import { Shell } from './app/Shell';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element');
}

/**
 * If a user opens a `#sync=` pairing link targeting `/dashboard`, forward it
 * straight to `/sync` so the standalone route captures and strips the secret
 * without adding any pairing code to the Dashboard entry bundle.
 */
if (window.location.hash.startsWith('#sync=')) {
  window.location.replace(`${syncHref()}${window.location.hash}`);
}

/**
 * Remember that this browser has reached the workspace, so a later visit to
 * `/` can go straight to `/dashboard` before paint (public/route-gate.js). It
 * is one localStorage flag, never a cookie, and a refused write is harmless.
 */
try {
  window.localStorage.setItem(RETURNING_KEY, '1');
} catch {
  // Private mode or blocked storage still opens the dashboard normally.
}

/**
 * The data worker owns IndexedDB, sql.js and the replayed view. `src/api.ts`
 * asks it for every request and falls back to the local service when this is
 * absent, so a context that cannot start a worker still opens the page.
 *
 * It is started before the first render: the worker queues requests that
 * arrive while it boots, and a page that waits for a handshake would flash an
 * empty state it does not have to.
 *
 * `?legacy=1` keeps `fetch` instead (#34): the worker is not started at all, so
 * there is no port for `api.ts` to prefer.
 */
const worker = startDataWorker(window.location.search);

/**
 * WebMCP is opt-in (default off): nothing is loaded, registered or connected
 * until the person enables the bridge in the Connect AI Agent dialog. When
 * opted in, the tool schemas stay in the worker's lazy chunk.
 */
void restoreWebMcpIfOptedIn({ port: worker });

/**
 * Records the last input modality on <html> so the press scale applies to
 * pointer presses only, never to a keyboard Space/Enter activation.
 */
installPressModality();

/**
 * Offline precache on HTTP(S) production builds only; deferred to `load` so it
 * never competes with first paint, and silent on browsers that refuse workers.
 */
registerServiceWorker();

/**
 * The shell is the app. It renders the real surfaces in its slots.
 */
createRoot(container).render(
  <StrictMode>
    <Shell />
  </StrictMode>,
);
