import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../ui/tokens.css';
import '../ui/icon.css';
import '../ui/motion.css';
import '../styles.css';
import '../app/Shell.css';
import { registerServiceWorker } from '../sw-register';
import { installPressModality } from '../app/pressModality';
import { Manual } from './Manual';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element');
}

installPressModality();
registerServiceWorker();

createRoot(container).render(
  <StrictMode>
    <Manual />
  </StrictMode>,
);
