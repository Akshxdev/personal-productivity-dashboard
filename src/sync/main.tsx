import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../ui/tokens.css';
import '../ui/icon.css';
import '../ui/motion.css';
import '../styles.css';
import '../storage/StoragePanel.css';
import { installPressModality } from '../app/pressModality';
import { isFileProtocol } from '../routes';
import { registerServiceWorker } from '../sw-register';
import { startDataWorker } from '../worker-boot';
import { SyncPage } from './SyncPage';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element');
}

const fileMode = isFileProtocol();
if (!fileMode) {
  startDataWorker(window.location.search);
}

installPressModality();
registerServiceWorker();

createRoot(container).render(
  <StrictMode>
    <SyncPage />
  </StrictMode>,
);
