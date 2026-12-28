import './app/mic-app';
import './app/update-notice';
import { updates } from './app/updates';

// Only the build has a service worker; on the dev server it would keep serving old files.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // After loading, so the 32 MB ffmpeg core does not compete with the page itself.
  window.addEventListener('load', () => void updates.register(navigator.serviceWorker, `${import.meta.env.BASE_URL}sw.js`));
  // An installed app stays open for days, and the browser looks for a new version only when a page opens.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void updates.check();
  });
}
