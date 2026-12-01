import type { CapacitorConfig } from '@capacitor/cli';

/**
 * iPhone app (Capacitor). The app ships the built SPA (`dist/`) and talks to the live
 * Netlify site for /api and email links — see docs/IOS.md.
 * appId is the App Store bundle ID: it cannot change after the first upload.
 */
const config: CapacitorConfig = {
  appId: 'com.dlmpinfotech.hrmscloud',
  appName: 'HRMS Cloud',
  webDir: 'dist',
  ios: {
    // Keep content clear of the notch and home indicator.
    contentInset: 'always',
    scheme: 'HRMS Cloud',
  },
};

export default config;
