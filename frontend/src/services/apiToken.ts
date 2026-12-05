/**
 * The backend's access token (backend/src/services/apiToken.ts). ./start.sh prints a link ending in
 * "#token=...": a fragment, so the token never goes to a server or a log. It's kept in localStorage
 * and sent on every request by apiFetch.
 */
const STORAGE_KEY = "8rack.apiToken";

/** True when the address carried a token (now saved and taken out of the address bar). */
export function captureApiTokenFromUrl(): boolean {
  const match = window.location.hash.match(/(?:^#|&)token=([^&]+)/);
  if (!match) return false;
  localStorage.setItem(STORAGE_KEY, decodeURIComponent(match[1]));
  // Out of the address bar, history and anything copied from it.
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return true;
}

/** The start.sh link opened in a tab already showing 8Rack only changes the #fragment - no page load,
 * so main.tsx's capture never runs. Catch it here and reload, so every view re-reads with the token.
 * Returns a function that stops listening. */
export function listenForApiTokenLink(reload: () => void = () => window.location.reload()): () => void {
  const onHashChange = () => {
    if (captureApiTokenFromUrl()) reload();
  };
  window.addEventListener("hashchange", onHashChange);
  return () => window.removeEventListener("hashchange", onHashChange);
}

export function getApiToken(): string | null {
  return localStorage.getItem(STORAGE_KEY);
}
