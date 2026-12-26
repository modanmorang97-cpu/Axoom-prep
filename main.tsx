import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {ErrorBoundary} from './components/ErrorBoundary.tsx';
import './index.css';

if (typeof window !== 'undefined') {
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const msg = String(reason?.message || reason || '').toLowerCase();
    const stack = String(reason?.stack || '').toLowerCase();
    const isHmrSocketNoise =
      (msg.includes('websocket') &&
        (msg.includes('closed without opened') ||
          msg.includes('failed to connect') ||
          msg.includes('err_connection_timed_out') ||
          stack.includes('@vite/client') ||
          stack.includes('vite/dist/client'))) ||
      (stack.includes('@vite/client') && msg.includes('connection'));
    if (isHmrSocketNoise) {
      event.preventDefault();
    }
  });
}

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
