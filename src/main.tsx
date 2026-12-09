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
 * The shell is the app. `?legacy=1` keeps the v1 page reachable until ticket
 * #32 deletes it; every other URL renders the shell with the real surfaces in
 * its slots, and the manual opens on the first visit.
 */
const legacy = new URLSearchParams(window.location.search).get('legacy') === '1';

createRoot(container).render(
  <StrictMode>{legacy ? <App /> : <Shell />}</StrictMode>,
);
