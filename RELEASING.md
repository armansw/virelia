# Releasing

## Cutting a release

Virelia's version lives in `package.json` (`"version": "X.Y.Z"`). A release is a git tag `vX.Y.Z` on `main` plus a GitHub Release of the same name; installed apps and servers compare themselves against the latest one.

1. Bump the version and stamp it into the desktop and mobile apps:
   ```bash
   npm version 1.2.0 --no-git-tag-version   # or edit "version" in package.json
   node scripts/stamp-version.mjs           # desktop/, mobile/ (Android versionCode 10200)
   npm run check && npm test
   git commit -am "Release 1.2.0"
   ```
2. Merge that commit to `main`, then tag the merged commit and push the tag:
   ```bash
   git switch main && git pull --ff-only
   git tag -a v1.2.0 -m "Virelia 1.2.0"
   git push origin v1.2.0
   ```
3. The tag starts `.github/workflows/release-apps.yml`. It refuses a tag that does not match `package.json`, stamps the version into the builds, builds the signed APK and the DMGs, and publishes the GitHub Release **Virelia v1.2.0** marked *latest*, with generated notes. Edit the notes on GitHub if you like: they are what the in-app update notice shows (as plain text).

Rules that keep updates working:

- Tags are plain `vX.Y.Z` (no suffixes) and only ever increase. Never move or reuse a tag: servers that update themselves refuse a tag that changed.
- Release from `main` only. Git installs move forward only (fast-forward), so a release must contain everything that was on `main` before it.
- Minor and patch stay below 100 (the Android `versionCode` is `major*10000 + minor*100 + patch`).
- A manual run of the workflow on `main` with **publish** updates the rolling `latest-apps` **prerelease** instead; it is never marked latest, so it does not trigger update notices. If an older `latest-apps` release is still a full release, mark it as a pre-release once on GitHub.

How each install picks the release up is described under *Updating* in the README.

## Native app builds

`.github/workflows/release-apps.yml` builds the Android APK and the macOS DMGs.

- **Release builds** run for a pushed `vX.Y.Z` tag, or a manual run on `main` with **publish** ticked. They need the Android signing secrets below and **fail** if any is missing. They are never signed with the Android debug key or a throwaway key, and the workflow checks the APK's certificate against your keystore before publishing.
- **Test builds** (a manual run without **publish**) work without secrets. The APK is then named `…UNSIGNED-TEST.apk`, is only kept as a workflow artifact and is never published.
- Publishing adds the files to the GitHub Release for the tag (or the `latest-apps` prerelease); an existing release is updated, never deleted.

## Android signing key (required for releases)

Create the key once and keep a safe offline backup. **If it is lost, existing installs can never be updated**; users would have to uninstall and reinstall.

```bash
keytool -genkeypair -v -storetype PKCS12 \
  -keystore virelia-release.keystore -alias virelia \
  -keyalg RSA -keysize 4096 -validity 10000 \
  -dname "CN=Virelia, O=armansw"
# Prints the certificate fingerprint you can publish for users to compare:
keytool -list -v -keystore virelia-release.keystore -alias virelia | grep SHA256
```

Add these repository secrets (Settings → Secrets and variables → Actions), for example with the GitHub CLI:

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | `base64 -w0 virelia-release.keystore` (macOS: `base64 -i virelia-release.keystore`) |
| `ANDROID_KEYSTORE_PASSWORD` | the keystore password |
| `ANDROID_KEY_ALIAS` | `virelia` (the `-alias` above) |
| `ANDROID_KEY_PASSWORD` | the key password (for a PKCS12 keystore this is the same as the keystore password) |

```bash
base64 -w0 virelia-release.keystore | gh secret set ANDROID_KEYSTORE_BASE64
gh secret set ANDROID_KEYSTORE_PASSWORD
gh secret set ANDROID_KEY_ALIAS --body virelia
gh secret set ANDROID_KEY_PASSWORD
```

APKs published before this change were signed with a different key, so Android will refuse to install the first properly signed release over them: uninstall the old app once, then install the new APK.

## macOS signing and notarization (optional)

Without these secrets the DMGs are built unsigned (named `…-unsigned.dmg`) and macOS warns on first open. Set all five, or none; a partial set fails the build.

| Secret | Value |
| --- | --- |
| `APPLE_CERT_P12_BASE64` | a **Developer ID Application** certificate with its private key, exported from Keychain Access as `.p12`, then `base64 -i cert.p12` |
| `APPLE_CERT_PASSWORD` | the password chosen when exporting the `.p12` |
| `APPLE_ID` | the Apple ID email of the developer account |
| `APPLE_TEAM_ID` | the 10-character Team ID (developer.apple.com → Membership) |
| `APPLE_APP_PASSWORD` | an app-specific password for that Apple ID (appleid.apple.com → Sign-In and Security) |

With them, the app bundles are signed with the hardened runtime and notarized, and each DMG is signed, notarized and stapled.

## Dependency pinning

- `mobile/` installs with `npm ci` from `mobile/package-lock.json`.
- `desktop/` installs with `npm ci` from `desktop/package-lock.json` (Electron 45, electron-builder 26; the macOS job uses Node 22). After changing a version in `desktop/package.json`, refresh the lockfile with `cd desktop && npm install --package-lock-only --ignore-scripts` and commit both files.
- Every action in the workflows is pinned to the full commit SHA of its release tag (the tag is noted next to it). To update one, resolve the new tag with `git ls-remote https://github.com/<owner>/<action> 'refs/tags/<tag>^{}'` and replace both the SHA and the comment.
