import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { env } from './env';

/** True inside the iPhone app (Capacitor), false in a normal browser. */
export const isNativeApp = Capacitor.isNativePlatform();

/**
 * The public web address of the site. In the browser this is the current origin; inside
 * the app the page runs from capacitor://localhost, so API calls and email/OAuth links
 * must use the live site (VITE_SITE_URL) instead.
 */
export function webOrigin(): string {
  if (isNativeApp) {
    if (!env.siteUrl) throw new Error('VITE_SITE_URL must be set for the phone app build (.env.mobile)');
    return env.siteUrl;
  }
  return window.location.origin;
}

/**
 * Email links (confirm sign-up, invitation, password reset) are https links to the live
 * site. With Universal Links set up (docs/MOBILE.md) iOS opens them in the app; this sends
 * the path and query to the router so the same pages handle them. Returns a cleanup.
 */
export function listenForAppLinks(navigate: (path: string) => void): () => void {
  if (!isNativeApp) return () => undefined;
  const handle = CapApp.addListener('appUrlOpen', ({ url }) => {
    try {
      const link = new URL(url);
      if (env.siteUrl && link.origin !== new URL(env.siteUrl).origin) return;
      navigate(`${link.pathname}${link.search}${link.hash}`);
    } catch {
      // Not a URL we understand — ignore.
    }
  });
  return () => void handle.then((h) => h.remove());
}
