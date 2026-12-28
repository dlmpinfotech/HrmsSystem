import type { CapacitorConfig } from '@capacitor/cli';

/**
 * iPhone and Android apps (Capacitor). The apps ship the built SPA (`dist/`) and talk to the
 * live Netlify site for /api and email links — see docs/MOBILE.md.
 * appId is the App Store bundle ID / Play Store package name: it cannot change after the first upload.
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
  plugins: {
    // Show phone notifications even while the app is open.
    PushNotifications: { presentationOptions: ['badge', 'sound', 'alert'] },
    // Only Google is bundled; enable others (e.g. apple) here when they are added.
    SocialLogin: {
      providers: { google: true, facebook: false, apple: false, twitter: false },
      logLevel: 1,
    },
  },
};

export default config;
