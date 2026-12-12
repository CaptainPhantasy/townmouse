/**
 * Says which Townmouse version is running.
 *
 * The version comes from the server's health check, so it is the version of
 * the copy that is serving this page and not of a file on a disk somewhere. It
 * is written into every element marked data-app-version-label and kept on the
 * root element for the window title. When it arrives, a "townmouse:version"
 * event is dispatched on the document.
 */
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9a-z.-]+)?$/i;

export function currentVersion() {
  return document.documentElement.dataset.appVersion || '';
}

export async function loadAppVersion() {
  try {
    const response = await fetch('/health', { cache: 'no-store' });
    if (!response.ok) return '';
    const version = String((await response.json()).version || '');
    if (!VERSION_PATTERN.test(version)) return '';
    document.documentElement.dataset.appVersion = version;
    for (const label of document.querySelectorAll('[data-app-version-label]')) {
      label.textContent = `Townmouse ${version}`;
    }
    document.dispatchEvent(new CustomEvent('townmouse:version', { detail: { version } }));
    return version;
  } catch (_) {
    return '';
  }
}

export function init() {
  void loadAppVersion();
}
