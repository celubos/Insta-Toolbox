# Insta Toolbox

### Latest version:

**Version 4.7.0** gives **Friend Watch** its own tab and makes it work from live lists, so follows and unfollows show up without refreshing, and leads Presence with **Live Like Me**. Friend Watch notifies you when people follow or unfollow you or friends you choose, running 24/7 in your own browser. Read its [changes, checksums and validation](docs/DEVELOPMENT_RELEASE.md).

**Tool highlights:**
- DM unsend and Mass DM unsend (Ghost mode)
- Mutual Checker
- Friend Watch (follow and unfollow notifications)
- "Presence" (emulation) tool(s)
______________
**Install the latest stable version [here](https://github.com/slaveofsolace/Insta-Toolbox/releases/latest/download/insta-toolbox.user.js)*** - **New here? *See the steps below***

**Please note: this install button always serves the latest published release; existing installs update in place.*

## New User Steps: Install in about a <ins>minute<ins>

There are two parts. Use either or both:

- **The tools on Instagram, in any browser (Chrome, Edge, Brave, Firefox, Safari):** Mutual Checker, Presence and DM Unsend come with the Tampermonkey script, below. It takes about a minute.
- **Watch and Live Like Me, around the clock:** the [Insta Toolbox app](docs/INSTALLATION.md#insta-toolbox-app) for Windows and macOS. It runs quietly in the tray even when your browser is closed. Watch tracks:
  - follows and unfollows;
  - unsent DMs;
  - deleted stories and posts.

  Live Like Me runs with daily limits and a full log. Setup happens inside the app.

### Tampermonkey, in any browser

1. Install [Tampermonkey](https://www.tampermonkey.net/).

2. **Chrome, Edge or Brave only:** open Tampermonkey's details in your browser's extensions page (`chrome://extensions/?id=dhdgffkkebhmkfjojejmpbldmpobfkfo` in Chrome). Turn on **Allow User Scripts**. Firefox and Safari skip this step.

   ![Tampermonkey details page showing the Allow User Scripts switch](docs/media/install/01-allow-user-scripts.png)

3. Click **[Install Insta Toolbox](https://github.com/slaveofsolace/Insta-Toolbox/releases/latest/download/insta-toolbox.user.js)**, then click the **Install** button on the left below the script details.

   ![Tampermonkey showing the Insta Toolbox userscript and its Install button](docs/media/install/02-install-userscript.png)

4. Open or reload [Instagram](https://www.instagram.com/). Click **IT**. If it is hidden, press `Alt+Shift+I`.

   ![The Insta Toolbox IT launcher after Instagram reloads](docs/media/install/03-open-toolbox.png)

## You're done — enjoy! :)

Need help or found a bug? [Submit a ticket](https://slaveofsolace.com/work/contact/) or [open an issue](https://github.com/slaveofsolace/Insta-Toolbox/issues).

### Like my work?

[![Buy me a coffee](https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png)](https://www.buymeacoffee.com/slaveofsolace)

Already on version 3.x or 4.x? Tampermonkey updates it in place. Remove any 2.x copy so only one panel loads.

See [Installation](docs/INSTALLATION.md) for the extension, desktop apps, web app, checksums, updates, and uninstall steps.

![Insta Toolbox workspace overview](docs/media/insta-toolbox-preview.png)

## What it does

- **Mutual Checker** compares the accounts Instagram returns. Browse, search, or download the results even when a list is partial. Partial results use “Not found” labels: a missing account may still be a mutual. [Why lists can be partial](docs/MUTUAL_CHECKER_PARTIAL_RESULTS.md).
- **Presence** opens on **Live Like Me**: it views stories, likes stories and posts, follows people on Explore and accepts incoming requests through Instagram's visible controls for the time you choose, at a Normal, Relaxed or Slow pace, optionally staying under an hourly limit per activity. A live dashboard shows time left and a counter per activity. A Quick session runs a set number of actions instead. Pause, Stop, and a private activity log stay available.
- **DM Unsend** removes your messages from the open conversation. **Start Ghost Mode** finds available conversations, asks for one confirmation, then cleans up ten conversations at a time. Each group of tabs finishes and closes before the next ten open. Keep the inbox tab open; Unsend clicks share the account pacing. Selected cleanups can use smaller batches.
- **Friend Watch**, in its own tab, reads your live Followers and Following and up to five friends every 30 minutes (or as often as you choose) and notifies you about follows and unfollows to, from and between you. An unfollow is confirmed by a second read in the same check before it is shown. Keep Instagram open on a computer that stays on to watch 24/7 for free. [How Friend Watch works](docs/FRIEND_WATCH.md).
- **Profile and content insights**, inside Mutual Checker, summarize loaded posts, linked hashtags and media types, with text and JSON downloads. Results describe the loaded sample, not a complete account history.
- **Workspace** keeps local imports, comparisons, reviewed plans, ledgers, and exports in the PWA or desktop app.

Live actions start disabled on every load. A follow, unfollow, or unsend run requires an action-specific confirmation. Stop remains available during a run. Challenge, rate-limit, wrong-thread, ambiguous-control, and uncertain-result checks stop the runner.

Mutual Checker waits before retrying rate-limited reads: Instagram's reset time when supplied, otherwise five minutes then ten. A countdown shows the wait; Stop cancels it. [Cooldown details](docs/MUTUAL_CHECKER_COOLDOWNS.md).

## Other ways to run it

**Tampermonkey is the active update channel.** All other packages are **On hold after 4.3.1**. Their existing code, data and downloads remain available; future feature work focuses on the userscript.

The Tampermonkey link always serves the latest published release. Other downloads stay pinned to [4.3.1](https://github.com/slaveofsolace/Insta-Toolbox/releases/tag/v4.3.1).

| Surface | Status | Release file |
| --- | --- | --- |
| Tampermonkey | Active | [Install userscript](https://github.com/slaveofsolace/Insta-Toolbox/releases/latest/download/insta-toolbox.user.js) |
| Chrome extension | On hold after 4.3.1 | [Download ZIP](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/Insta-Toolbox-Extension-4.3.1.zip) |
| Windows desktop | On hold after 4.3.1 | [Download installer](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/Insta-Toolbox-Setup-4.3.1.exe) |
| macOS desktop | On hold after 4.3.1 | [Download DMG](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/Insta-Toolbox-4.3.1-universal.dmg) |
| macOS portable | On hold after 4.3.1 | [Download ZIP](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/Insta-Toolbox-4.3.1-universal.zip) |
| Web/PWA | On hold after 4.3.1 | [Download web package](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/insta-toolbox-web-4.3.1.zip) |

Windows packages are unsigned. macOS packages are ad-hoc signed, but not Developer ID signed or notarized. Confirm the checksum before opening a download.

### Check a download

Download [SHA256SUMS.txt for 4.3.1](https://github.com/slaveofsolace/Insta-Toolbox/releases/download/v4.3.1/SHA256SUMS.txt) for the held packages. For the latest userscript, use checksums from its release.

Windows PowerShell:

```powershell
Get-FileHash .\Insta-Toolbox-Setup-4.3.1.exe -Algorithm SHA256
```

macOS:

```sh
shasum -a 256 Insta-Toolbox-4.3.1-universal.dmg
```

Match the printed hash to the file's entry in `SHA256SUMS.txt`.

## Data and permissions

Insta Toolbox is local-first. It does not ask for an Instagram password, read cookies directly, send analytics, or use a remote control service. The overlay uses the Instagram session already active in the tab. Required host access is limited to Instagram. Pairing requests optional access only to the exact workspace origin you approve.

Instagram utilities that run locally in your browser. Check mutuals, review follow or unfollow targets, and unsend your own messages from the conversation you have open.

Local workspace data may include account labels, captured lists, plans, message records, and action ledgers. Export or delete it from the app when you choose. Do not publish exports that contain private account data.

Read [Security](SECURITY.md) for supported versions and private vulnerability reporting. The detailed boundary review is in [Security Review](docs/SECURITY_REVIEW.md).

## Remove it

- **Tampermonkey:** open the Tampermonkey dashboard and delete **Insta Toolbox**.
- **Chrome extension:** open `chrome://extensions` and remove **Insta Toolbox**.
- **Windows:** uninstall **Insta Toolbox** from **Installed apps**.
- **macOS:** quit the app and move **Insta Toolbox** from Applications to Trash.
- **PWA:** uninstall it from the browser's app menu. Clear the site's storage if you also want to erase local workspace data.

## Develop locally

Requirements: Git and Node.js 24.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm run assemble
pnpm test
```

Useful checks:

```sh
pnpm run qa:extension
pnpm run qa:chrome
pnpm run qa:browser:check
pnpm run qa:overlay:check
pnpm run verify:repo-hygiene
```

The development matrix covers the PWA, extension, userscript, layout controls, and packaged apps. Version 4.7.0 gives Friend Watch its own tab and live-list reads and leads Presence with Live Like Me. Version 4.6.2 re-reads shuffled Mutual Checker lists. Version 4.6.1 removes extra steps. Version 4.6.0 adds Friend Watch. Version 4.5.0 checks your own followers and following through the list route that still works after Instagram retired its account lookups. DM Unsend and Ghost Mode run the 4.3.9 code; the 4.3.10 discovery-recovery change was withdrawn. Installed 4.3.9 completed native list scans, Presence controls, serial-tab history retention, loaded-post Insights and one approved message removal. Its Ghost discovery lost state during a full-page navigation, so complete acceptance remains held. The timed 377-activity Live Like Me result belongs to 4.3.8. Official release also requires authorized maintainer dispatch/review access, which is unavailable. Fixtures do not prove authenticated Instagram behavior.

See [Contributing](CONTRIBUTING.md), [Maintainer Guide](docs/MAINTAINER_GUIDE.md), [4.7.0 compatibility](docs/compatibility/4.7.0.md), and [4.7.0 acceptance](docs/acceptance/4.7.0.md). The held packages retain their [4.3.1 compatibility](docs/compatibility/4.3.1.md) and [acceptance record](docs/acceptance/4.3.1.md).

## License and credit

MIT licensed. Copyright (c) 2026 [slaveofsolace](https://github.com/slaveofsolace).

Redistributed original or modified copies must keep the copyright and MIT license notice. Third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
