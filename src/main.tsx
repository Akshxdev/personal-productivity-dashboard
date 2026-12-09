import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './App';
import { Shell } from './app/Shell';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element');
}

/**
 * The data worker owns IndexedDB, sql.js and the replayed view. `src/api.ts`
 * asks it for every request and falls back to the local service when this is
 * absent, so a context that cannot start a worker still opens the page.
 *
 * It is started before the first render: the worker queues requests that
 * arrive while it boots, and a page that waits for a handshake would flash an
 * empty state it does not have to.
 */
try {
  const worker = new Worker(new URL('../engine/worker.ts', import.meta.url), {
    type: 'module',
  });
  window.__ppdWorker = worker;
} catch {
  // No worker here: the page keeps the HTTP service as its transport.
}

/**
 * The shell is the app. `?legacy=1` keeps the v1 page reachable until ticket
 * #32 deletes it; every other URL renders the shell with the real surfaces in
 * its slots, and the manual opens on the first visit.
 */
const legacy = new URLSearchParams(window.location.search).get('legacy') === '1';

createRoot(container).render(
  <StrictMode>{legacy ? <App /> : <Shell />}</StrictMode>,
);
