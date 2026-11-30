# Insta Toolbox 4.6.0

Version **4.6.0** follows 4.5.0 on the Tampermonkey release channel.
Extension, desktop and web/PWA packages stay on hold at
[4.3.1](https://github.com/celubos/Insta-Toolbox/releases/tag/v4.3.1).

## Install or update

1. Install [Tampermonkey](https://www.tampermonkey.net/). In Chrome 138 or newer, enable **Allow User Scripts** in Tampermonkey's extension details; older Chrome and Edge use Developer Mode.
2. Open the [release install link](https://github.com/slaveofsolace/Insta-Toolbox/releases/latest/download/insta-toolbox.user.js) or the [commit-pinned 4.6.0 userscript](https://raw.githubusercontent.com/celubos/Insta-Toolbox/7a58012c6bbfe3e7b8b1acac7c8f15fa57d0afa2/userscripts/insta-toolbox.user.js). Choose **Install**, or **Update** if Insta Toolbox is already installed.
3. Reload Instagram and open **IT**. Keep one Insta Toolbox copy enabled.

The pinned file is **917,397 bytes**, SHA-256:

`027b6828c0ed40aa489dc1f0331d4f96c04417edb95c63144f2f4fa1a686fc54`

Tampermonkey checks the stable release URL for updates. A development build
does not update itself to a later development build; reopen this page instead.
Existing userscript identity, author and stable update URLs are preserved.

## Changes since 4.5.0

- **Friend Watch:** scheduled, local follow and unfollow notifications for your
  account and up to five friends from your Followers or Following, with changes
  between you highlighted. Unfollows need two finished checks in a row; it runs
  24/7 in a browser on a computer that stays on. See [Friend Watch](FRIEND_WATCH.md).

## Changes in 4.5.0

- **Mutual Checker:** works again after Instagram retired its account lookups;
  your own account is read through the list route bound to the signed-in
  account.
- **DM Unsend:** recognizes your messages in Instagram's current layout.

See the [changelog](../CHANGELOG.md), [4.6.0 acceptance](acceptance/4.6.0.md)
and [4.6.0 compatibility](compatibility/4.6.0.md).

## Verification

Full local and CI results for the exact candidate are recorded in its pull
request; live results are in the [acceptance record](acceptance/4.6.0.md).
Publication promotes the exact successful main CI artifacts through the
protected release workflow.
