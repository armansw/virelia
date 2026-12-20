# Releasing the native apps

`.github/workflows/release-apps.yml` builds the Android APK and the macOS DMGs.

- **Release builds** run for a pushed `v*` tag, or a manual run on `main` with **publish** ticked. They need the Android signing secrets below and **fail** if any is missing. They are never signed with the Android debug key or a throwaway key, and the workflow checks the APK's certificate against your keystore before publishing.
- **Test builds** (a manual run without **publish**) work without secrets. The APK is then named `…UNSIGNED-TEST.apk`, is only kept as a workflow artifact and is never published.
- Publishing adds the files to the GitHub Release for the tag (or `latest-apps`); an existing release is updated, never deleted.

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
- `actions/checkout` is pinned to a commit SHA. `setup-node`, `setup-java`, `upload-artifact` and `download-artifact` still use version tags; pin each with its verified SHA, e.g. `gh api repos/actions/setup-node/git/ref/tags/v4 --jq .object.sha` (dereference annotated tags with `gh api repos/actions/setup-node/git/tags/<sha>`).
