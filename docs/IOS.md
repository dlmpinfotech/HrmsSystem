# iPhone app (App Store)

The iPhone app is the same React app wrapped with [Capacitor](https://capacitorjs.com). The
Xcode project lives in `ios/`; the built website (`dist/`) is copied into it. The app calls
the **live Netlify site** for `/api` and Supabase directly, so the website must be deployed first.

## What you need

| | |
|---|---|
| A Mac with **Xcode** (latest from the Mac App Store) | iOS apps can only be built and signed on macOS. No Mac? Use a cloud Mac (GitHub Actions macOS runner, Codemagic, MacinCloud). |
| **Apple Developer Program** (US$99 / year) | https://developer.apple.com/programs — needed for TestFlight and the App Store. |
| Node 24+ | Required by the Capacitor CLI (`node --version`). |

Swift Package Manager is used — no CocoaPods install needed.

## One-time setup

1. **Bundle ID.** `capacitor.config.ts` → `appId` is `com.dlmpinfotech.hrmscloud`. Change it now if you
   want another one (it can never change after the first upload), then also change it in
   `public/.well-known/apple-app-site-association` and in Xcode (*Signing & Capabilities*).
2. **App build settings.** Create `.env.ios` in the project root (it is git-ignored) with the
   **live** values — the local `.env` placeholder site URL will not work in the app:

   ```
   VITE_SITE_URL=https://your-live-site.netlify.app
   VITE_SUPABASE_URL=https://xxxx.supabase.co
   VITE_SUPABASE_ANON_KEY=...
   VITE_BRAND_NAME=HRMS Cloud
   ```
3. **App Store Connect** (https://appstoreconnect.apple.com) → *Apps → +* → New App, pick the bundle ID above.
4. **App icon & splash.** Put a 1024×1024 PNG (no transparency) at `resources/icon.png`, then run
   `npx @capacitor/assets generate --ios`.
5. **Universal Links** (so email links — confirm sign-up, invitation, password reset — open the app):
   - Find your **Team ID** at https://developer.apple.com/account → Membership.
   - In `public/.well-known/apple-app-site-association` replace `TEAMID` with it; commit and deploy.
     Check `https://<your-site>/.well-known/apple-app-site-association` shows the JSON.
   - Xcode → target *App* → **Signing & Capabilities → + Capability → Associated Domains** →
     add `applinks:<your-site-host>` (no `https://`).

   Without this step the app still works; email links just open in Safari instead.

## Every release

On the Mac, in the project folder:

```
git pull
npm ci
npm run ios:build     # web build with .env.ios + copy into ios/
npm run ios:open      # opens Xcode
```

In Xcode:
1. Select the *App* target → **Signing & Capabilities** → tick *Automatically manage signing*, pick your Team.
2. **General → Identity**: raise *Version* (e.g. 1.0.1) and *Build* (1, 2, 3 … — must increase on every upload).
3. Run once on a simulator or a plugged-in iPhone to check sign-in and the portal.
4. Device menu → **Any iOS Device (arm64)** → **Product → Archive**.
5. Organizer → **Distribute App → App Store Connect → Upload**.
6. App Store Connect → **TestFlight** to test on real phones, then fill in the listing
   (screenshots, privacy details, **demo login for the reviewer**) and **Submit for Review**.

## How the app differs from the website

- API calls go to `VITE_SITE_URL/api/...` (`src/lib/native.ts`). The API accepts the app's origin
  `capacitor://localhost` (`netlify/lib/http.ts`).
- Google / Microsoft sign-in buttons are hidden in the app: Google blocks sign-in inside app web
  views, and App Store rule 4.8 would require *Sign in with Apple* as well. Email + password works.
- Netlify headers (CSP etc.) do not apply inside the app.

## App Review tips

Apple rejects apps that are "just a website" (guideline 4.2). Give the reviewer a working demo
account in the review notes, make sure every screen works on a phone, and consider native extras
(push notifications, Face ID unlock) if a review is rejected for 4.2.
