import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { Shell } from './app/Shell';
import './styles.css';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element');
}

/**
 * The shell is a preview until the surfaces move into it. `?shell=1` renders
 * the new frame with the same placeholder slots; every other URL renders the
 * app exactly as it is, so the shipped page is untouched by this branch.
 */
const previewShell =
  new URLSearchParams(window.location.search).get('shell') === '1';

createRoot(container).render(
  <StrictMode>{previewShell ? <Shell /> : <App />}</StrictMode>,
);
