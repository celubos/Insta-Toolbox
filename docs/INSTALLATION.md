# Install Insta Toolbox

## Choose a version

The current version is **4.7.0**. The install steps below use the release channel, which always serves the latest published release.

The exact tested 4.7.0 file is also available as a [commit-pinned download](https://raw.githubusercontent.com/celubos/Insta-Toolbox/b726839e4db196e07616b7e116a466df1fa55406/userscripts/insta-toolbox.user.js). See [4.7.0 changes, checksum and validation](DEVELOPMENT_RELEASE.md). If Insta Toolbox is already installed, Tampermonkey offers **Update** instead of **Install**. Reload Instagram afterward.

**Tampermonkey is the active update channel.** Chrome extension, Windows/macOS desktop and web/PWA packages are **On hold after 4.3.1**. Existing downloads and local data remain available.

The Tampermonkey link always installs the latest published release. Other package links stay pinned to 4.3.1.

Tampermonkey is the quickest way to put the toolbox on Instagram. Desktop and web builds provide the larger local workspace for imports, comparisons, reviewed plans, ledgers, and exports.

## Tampermonkey: about one minute

1. Install [Tampermonkey](https://www.tampermonkey.net/).

2. **Chrome, Edge or Brave:** open your browser's extensions page and select **Details** on Tampermonkey. Turn on **Allow User Scripts**. In Chrome, this page is `chrome://extensions/?id=dhdgffkkebhmkfjojejmpbldmpobfkfo`. Firefox and Safari skip this step.

   On Chrome 138 and newer, this is a separate permission from the script's
   enabled switch. An installed, enabled script cannot run until this permission
   is on. See [Tampermonkey's instructions](https://www.tampermonkey.net/faq.php?locale=en&q=Q209)
   and [Chrome's documentation](https://developer.chrome.com/docs/extensions/reference/api/userScripts#chrome_versions_138_and_newer_allow_user_scripts_toggle).

   ![Tampermonkey details page showing the Allow User Scripts switch](media/install/01-allow-user-scripts.png)

3. Open **[Install Insta Toolbox](https://github.com/slaveofsolace/Insta-Toolbox/releases/latest/download/insta-toolbox.user.js)**, then click the **Install** button on the left below the script details.

   ![Tampermonkey showing the Insta Toolbox userscript and its Install button](media/install/02-install-userscript.png)

4. Open or reload [Instagram](https://www.instagram.com/). Click **IT** or press `Alt+Shift+I`.

   ![The Insta Toolbox IT launcher after Instagram reloads](media/install/03-open-toolbox.png)

**You're done — enjoy! :)**

Need help or found a bug? [Submit a ticket](https://slaveofsolace.com/work/contact/) or [open an issue](https://github.com/slaveofsolace/Insta-Toolbox/issues).

Like my work?

[![Buy me a coffee](https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png)](https://www.buymeacoffee.com/slaveofsolace)

The panel should show **Mutual Checker**, **Presence**, and **DM Unsend**. Manual Follow / Unfollow is inside Presence.

### Upgrade from 2.x

Versions 3 and 4 share a userscript identity and update channel that differs from 2.x. Remove any 2.x userscript before installing the current release. Current versions prevent multiple copies from mounting more than one launcher, but keeping one copy enabled makes updates simpler.

Export important local data before upgrading. Version 3.0 does not read,
migrate, or delete 2.x browser or desktop state. It starts clean and leaves the
older local data untouched.

### Update

Tampermonkey checks the stable release URL in the script metadata. To update immediately, open the Tampermonkey dashboard, select **Insta Toolbox**, and choose **Check for updates**. You can also reopen the install link above.

### Remove

Open the Tampermonkey dashboard, locate **Insta Toolbox**, and choose **Delete**. Clear storage for `instagram.com` only if you also intend to remove locally saved overlay preferences and data.

## Insta Toolbox app

[Watch](WATCH.md) and the app version of Live Like Me run in the Insta Toolbox desktop app. It runs quietly in the tray around the clock, with or without a browser open.

1. Open the [latest release](https://github.com/slaveofsolace/Insta-Toolbox/releases/latest) and download the installer: `Insta-Toolbox-Setup-<version>.exe` for Windows, or `Insta-Toolbox-<version>-universal.dmg` for macOS.
2. Run it:
   - **Windows:** the installer is not code-signed, so Windows may show **Windows protected your PC**. Choose **More info**, then **Run anyway**.
   - **macOS:** open the DMG, drag Insta Toolbox to Applications, then control-click it and choose **Open** the first time.
3. The app opens on Watch setup:
   - Choose **Open Instagram** and sign in, in the window that opens. Instagram may treat this as a new device and email you or ask for a code once.
   - Pick the people to watch.
   - Choose **Finish now with the recommended settings**, or step through the rest.
   - Setup also asks whether Insta Toolbox should start with Windows (or open at login on macOS), in the tray.

Closing the window keeps the app running in the tray. Quit from the tray icon.

**Updates.** The app updates itself from GitHub releases and tells you when an update is ready. On macOS, where the app is not notarized, it tells you to download the new version instead.

**Advanced: Watch as a Chrome extension.** The repository also contains a Chrome extension build of Watch, in `browser-extension/`. It is not released. To try it, build it with `pnpm run build:browser-extension` and load `dist/browser-extension` with **Load unpacked** in Developer mode. With the extension installed, a Tampermonkey copy of the toolbox stands down, so the two never run twice.

To remove it, open `chrome://extensions`, select **Remove**, and delete the extracted folder if you no longer need it. Removing the extension deletes its stored Watch data. Export it first from Watch settings if you want to keep it.

The older [4.3.1 extension ZIP](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/Insta-Toolbox-Extension-4.3.1.zip) is still attached to its own release for anyone who needs it.

## Windows desktop app

1. [Download the Windows installer](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/Insta-Toolbox-Setup-4.3.1.exe) and [checksums](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/SHA256SUMS.txt).
2. Verify the checksum.
3. Double-click the installer.

The release provides one installer file. The setup wizard lets you choose an
installation directory. It may show a Windows SmartScreen warning because public
builds are unsigned. Check the release checksum and repository source before
choosing **More info** and **Run anyway**.

Uninstall from **Settings > Apps > Installed apps > Insta Toolbox**.

## macOS desktop app

1. [Download the macOS DMG](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/Insta-Toolbox-4.3.1-universal.dmg) and [checksums](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/SHA256SUMS.txt).
2. Verify the checksum.
3. Open the DMG and drag **Insta Toolbox** to Applications.

The universal package targets Intel and Apple Silicon. Public builds are not notarized unless the release notes explicitly say they are. On first launch, control-click the app, choose **Open**, then confirm the macOS warning.

The release also includes a [portable macOS ZIP](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/Insta-Toolbox-4.3.1-universal.zip). Verify its checksum, extract it, and move **Insta Toolbox** to Applications. It contains the same universal app and has the same signing and notarization limits as the DMG.

To remove it, quit the app and move **Insta Toolbox** from Applications to Trash. Remove its application data separately only if you want to erase local workspace history.

## Web app and PWA

Open the hosted workspace at:

**[slaveofsolace.github.io/Insta-Toolbox](https://slaveofsolace.github.io/Insta-Toolbox/)**

Use the browser's **Install app** command for a standalone PWA window. Browser wording varies.

To self-host it:

1. [Download the web package](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/insta-toolbox-web-4.3.1.zip).
2. Verify its checksum.
3. Extract the ZIP.
4. Serve the extracted `insta-toolbox-web` directory over HTTPS or a loopback HTTP origin.

Do not open `index.html` through a `file:` URL. Service workers and PWA installation require a secure or loopback web origin.

To remove an installed PWA, use the browser's app menu. Clear that site's storage if you also want to erase its local data.

## Verify release checksums

Download `SHA256SUMS.txt` from the same release as the package.

### Windows PowerShell

```powershell
Get-FileHash .\Insta-Toolbox-Setup-4.3.1.exe -Algorithm SHA256
Get-FileHash .\Insta-Toolbox-Extension-4.3.1.zip -Algorithm SHA256
```

### macOS or Linux

```sh
shasum -a 256 Insta-Toolbox-4.3.1-universal.dmg
shasum -a 256 insta-toolbox-web-4.3.1.zip
```

The printed hash must match the corresponding line in `SHA256SUMS.txt`. A mismatch means the file should not be opened.

## Build from source

Install Git and Node.js 24, then run:

```sh
git clone https://github.com/slaveofsolace/Insta-Toolbox.git
cd Insta-Toolbox
corepack enable
pnpm install --frozen-lockfile
pnpm run assemble
pnpm test
```

Build outputs are generated from source. Do not edit the generated userscript by hand.

Common package commands:

```sh
pnpm run dist:win
pnpm run dist:mac
pnpm run verify:desktop-archive
pnpm run qa:mac-package
```

## Troubleshooting

### The Instagram panel is missing

- Confirm that only one Insta Toolbox script or extension is enabled.
- Confirm that the page URL begins with `https://www.instagram.com/`.
- Reload the tab after installation.
- For Tampermonkey on Chrome, enable **Allow User Scripts**.
- Open the script metadata and confirm that it came from the stable release URL in this guide.

### The desktop app opens with an unsigned-app warning

Verify the SHA-256 checksum first. Follow the Windows or macOS steps above only when the hash matches the release manifest.

### A live action stops

Read the reason shown in the active tool. Challenge, rate-limit, wrong-thread, changed-target, ambiguous-control, and uncertain-result states intentionally stop the run. Reloading does not re-enable a previous action capability.

## Acceptance and support

Version 4.6.0 adds [Friend Watch](FRIEND_WATCH.md): scheduled follow and
unfollow notifications that run in your own browser. Allow notifications for
instagram.com when asked.

Version 4.5.0 checks your own followers and following again after Instagram
retired the account lookups Mutual Checker used. Run it from your profile to
confirm the totals. Other accounts are read from their open profile.

DM Unsend and Ghost Mode run the 4.3.9 code. The 4.3.10 Restore found
conversations change was withdrawn in 4.5.0. Unsend recognizes your
messages in Instagram's current message layout. No new permissions are requested.

Installed 4.3.9 verified native list scans, Presence controls, history retention,
Insights and an approved one-message Unsend. Ghost discovery lost its inventory
on full-page navigation. Installed recovery and Ghost execution still require
acceptance; official publication and protected current-main promotion remain held.

The four manager-storage grants introduced in 4.3.8 access this userscript's
private history storage. The 500-entry display/export limit is not a global
physical-storage cap. Identity, author and stable installation URLs remain
unchanged.

- [4.7.0 acceptance](acceptance/4.7.0.md)
- [4.7.0 compatibility](compatibility/4.7.0.md)
- [4.6.2 acceptance](acceptance/4.6.2.md)
- [4.6.2 compatibility](compatibility/4.6.2.md)
- [4.6.1 acceptance](acceptance/4.6.1.md)
- [4.6.1 compatibility](compatibility/4.6.1.md)
- [4.6.0 acceptance](acceptance/4.6.0.md)
- [4.6.0 compatibility](compatibility/4.6.0.md)
- [4.5.0 acceptance](acceptance/4.5.0.md)
- [4.5.0 compatibility](compatibility/4.5.0.md)
- [4.3.10 userscript candidate acceptance](acceptance/4.3.10.md)
- [4.3.10 userscript compatibility](compatibility/4.3.10.md)
- [4.3.1 acceptance record](acceptance/4.3.1.md)
- [4.3.1 compatibility](compatibility/4.3.1.md)
- [Operator acceptance guide](OPERATOR_ACCEPTANCE.md)
- [Security policy](../SECURITY.md)
- [Open an issue](https://github.com/slaveofsolace/Insta-Toolbox/issues)
