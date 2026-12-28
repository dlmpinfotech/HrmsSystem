# Phone apps — iPhone (App Store) and Android (Play Store)

Both apps are the same React app wrapped with [Capacitor 8](https://capacitorjs.com). The native
projects live in `ios/` and `android/`; the built website (`dist/`) is copied into them. The apps
call the **live Netlify site** for `/api`, so deploy the website first.

| | iPhone | Android |
|---|---|---|
| Build on | a **Mac** with Xcode (or a cloud Mac) | **Windows/Mac/Linux** with Android Studio |
| Store account | Apple Developer Program, US$99 / year | Google Play Console, US$25 once |
| App ID | `com.dlmpinfotech.hrmscloud` (bundle ID) | `com.dlmpinfotech.hrmscloud` (package name) |

The app ID is set in `capacitor.config.ts` and can never change after the first store upload.

## 1. App settings — `.env.mobile`

Create `.env.mobile` in the project root (git-ignored) with the **live** values:

```
VITE_SITE_URL=https://dlmphrms.netlify.app
VITE_SUPABASE_URL=https://xxxx.supabase.co
VITE_SUPABASE_ANON_KEY=...
VITE_BRAND_NAME=HRMS Cloud
VITE_GOOGLE_WEB_CLIENT_ID=xxxx.apps.googleusercontent.com
VITE_GOOGLE_IOS_CLIENT_ID=yyyy.apps.googleusercontent.com
```

These are all public values (they end up in the app). Never put a client **secret** here.

## 2. Google sign-in / sign-up

On the **website**, Google uses the *Web application* client through Supabase (see
DEPLOYMENT.md §3b). Inside the **apps**, Google blocks its web page, so the apps use the
phone's own Google account picker and pass the token to Supabase. That needs, in the same
Google Cloud project (**Google Auth Platform → Clients → Create client**):

| Client | Settings |
|---|---|
| **Web application** (already exists) | Its Client ID → `VITE_GOOGLE_WEB_CLIENT_ID` |
| **iOS** | Bundle ID `com.dlmpinfotech.hrmscloud` → Client ID → `VITE_GOOGLE_IOS_CLIENT_ID` |
| **Android** (one per signing key) | Package `com.dlmpinfotech.hrmscloud` + **SHA-1** of the key (see below) |

Then **Supabase → Authentication → Sign In / Providers → Google → Client IDs**: enter the Web,
iOS and Android client IDs separated by commas (Web first), and save.

**iOS URL scheme:** Xcode → target *App* → **Info → URL Types → +** → *URL Schemes* = the iOS
client ID reversed, e.g. `com.googleusercontent.apps.yyyy` (shown as *iOS URL scheme* on the
iOS client's page).

**Android SHA-1:** Android Studio → *Gradle* panel → `app › Tasks › android › signingReport`
(debug key), and for the Play Store copy the **App signing key certificate SHA-1** from Play
Console → *Test and release → App integrity*. Create one Android client per SHA-1.

New people who sign up with Google see a short **Set up your company** form (company, phone,
plan) and get a free trial, the same as the email sign-up. Microsoft shows as *Coming soon*;
it switches on by itself once Azure is enabled in Supabase (website only for now).

> **App Store rule 4.8:** an iPhone app that offers Google sign-in must also offer
> **Sign in with Apple**. Add it before submitting to Apple (not needed for Android).

## 3. Build

```
npm ci
npm run mobile:build      # web build with .env.mobile + copy into ios/ and android/
```

### Android (works on Windows)
1. Install **Android Studio**, then `npm run android:open`.
2. Run on an emulator or a USB-connected phone (▶) and test sign-in.
3. **Build → Generate Signed App Bundle** → create a keystore (keep it and its passwords safe —
   you need the same key for every update) → `.aab` file.
4. Play Console → create the app → **Production / Internal testing → Create release** → upload the `.aab`.
5. Raise `versionCode` and `versionName` in `android/app/build.gradle` for every new upload.

### iPhone (Mac only)
1. `npm run ios:open` → target *App* → **Signing & Capabilities** → tick *Automatically manage signing*, pick your Team.
2. **General → Identity**: raise *Version* and *Build* for every upload.
3. Run on a simulator or iPhone to test.
4. **Any iOS Device (arm64)** → **Product → Archive** → **Distribute App → App Store Connect → Upload**.
5. App Store Connect → TestFlight → fill in the listing, privacy details and a **demo login for
   the reviewer** → **Submit for Review**.

### iPhone build on GitHub (no Mac, free)

`.github/workflows/ios.yml` builds the app on GitHub's Macs (free minutes: about 200 Mac
minutes / month on a private repo) and uploads an **unsigned** `.ipa`.

1. GitHub → repo → **Settings → Secrets and variables → Actions → New repository secret**:
   name `ENV_MOBILE`, value = the whole contents of your `.env.mobile`.
2. **Actions → iOS build (unsigned, for testing) → Run workflow** (it also runs on every push
   to `main` that changes the app).
3. Open the finished run → **Artifacts → HRMSCloud-iOS-unsigned** → download and unzip →
   `HRMSCloud-unsigned.ipa`.
4. Install on your iPhone from Windows with **Sideloadly** (sideloadly.io; needs iTunes and
   iCloud for Windows): plug in the iPhone, drop the `.ipa`, sign in with a **separate free
   Apple ID**, Start. On the iPhone: **Settings → General → VPN & Device Management** → trust
   the developer, and turn on **Settings → Privacy & Security → Developer Mode**.

Free-Apple-ID installs expire after **7 days** (re-install to renew), max 3 apps, only your
own plugged-in phones. For TestFlight / the App Store, get the Apple Developer account and
extend the workflow to sign and upload.

## 4. Email links opening the app (optional)

Without this, links in emails (confirm sign-up, invitation, password reset) open the website,
which works fine.

- **iPhone:** replace `TEAMID` in `public/.well-known/apple-app-site-association` with your Apple
  Team ID and deploy; Xcode → **Signing & Capabilities → + Associated Domains** →
  `applinks:dlmphrms.netlify.app`.
- **Android:** add `public/.well-known/assetlinks.json` with the app's SHA-256 fingerprint and an
  `autoVerify` intent filter for `https://dlmphrms.netlify.app` in `android/app/src/main/AndroidManifest.xml`.

## 5. Notifications (bell + phone push)

Everyone signed in has a **bell** in the top bar (and a full list at `/portal/inbox` or `/admin/inbox`).
The database raises a notification whenever something important happens, whichever screen made the
change: leave requests and decisions, comp-off, leave encashment, attendance corrections, documents,
HR helpdesk replies, payslips, assets, approval delegation, vendor support tickets, payments, invoices,
leads and demos. The person who made the change is not notified about their own action.

1. Run migrations `0019_app_notifications.sql` and `0020_passkeys.sql` in Supabase (SQL editor, in order).
2. The bell works straight away. For **phone push**, add the settings below in Netlify and rebuild the app.

**Android** (Firebase Cloud Messaging)
1. Firebase console → create a project → add an Android app with the package `com.dlmpinfotech.hrmscloud`.
2. Download `google-services.json` into `android/app/` (it is git-ignored on purpose; `build.gradle` picks it up).
3. Project settings → Service accounts → Generate new private key → paste the JSON into the Netlify variable `FCM_SERVICE_ACCOUNT_JSON`.
4. Rebuild: `npm run mobile:build`, then run from Android Studio. The app asks "Allow notifications" at first sign-in.

**iPhone** (Apple Push). Needs a paid Apple Developer account — a free Apple ID (7-day sideload) cannot receive push.
1. In Xcode → Signing & Capabilities → add **Push Notifications** (this creates `App.entitlements`).
2. developer.apple.com → Keys → create a key with *Apple Push Notifications service* → download the `.p8`.
3. Netlify variables: `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID`, `APNS_PRIVATE_KEY` (the .p8 text), `APNS_PRODUCTION=true` (use `false` for Xcode-installed builds).

The server sends pushes within seconds of a change (the app nudges `/api/push`) and every minute as a safety net.
Signing out removes the phone's token, so the next person on that phone never sees the previous person's alerts.

## 6. Fingerprint / face login

- **Phone apps:** Security page → *Fingerprint / Face login* → Turn on. After signing out, opening the
  app shows the fingerprint / face prompt by itself and signs the person back in. Android face unlock
  that the phone classes as "weak" is allowed. If it fails the message names the step that failed.
- **Computers (website):** Security page → *Face / fingerprint on this computer*. This uses a passkey: Windows Hello
  (face camera or fingerprint), Touch ID, etc. The face / fingerprint never leaves the computer; the
  server stores only a public key. The login page then shows *Sign in with face / fingerprint*.
  Windows: Settings → Accounts → Sign-in options → set up Windows Hello Face or Fingerprint first.

## How the apps differ from the website

- API calls go to `VITE_SITE_URL/api/...` (`src/lib/native.ts`); the API accepts the app origins
  `capacitor://localhost` (iPhone) and `https://localhost` (Android) (`netlify/lib/http.ts`).
- Google uses the native account picker (`src/lib/googleNative.ts`).
- Netlify headers (CSP etc.) do not apply inside the apps.

## App Review tips

Apple rejects apps that are "just a website" (guideline 4.2). Give reviewers a working demo
account, make sure every screen works on a phone, and consider native extras (push
notifications, Face ID) if a review is rejected for 4.2.
