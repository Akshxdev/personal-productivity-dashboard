import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerServiceWorker } from '../sw-register';
import { installPressModality } from '../app/pressModality';
import { LandingPage } from './LandingPage';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element');
}

installPressModality();
registerServiceWorker();

createRoot(container).render(
  <StrictMode>
    <LandingPage />
  </StrictMode>,
);
