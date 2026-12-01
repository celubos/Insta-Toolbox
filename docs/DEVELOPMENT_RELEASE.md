# Insta Toolbox 4.7.0

Version **4.7.0** follows 4.6.2 on the Tampermonkey release channel.
Extension, desktop and web/PWA packages stay on hold at
[4.3.1](https://github.com/celubos/Insta-Toolbox/releases/tag/v4.3.1).

## Install or update

1. Install [Tampermonkey](https://www.tampermonkey.net/). In Chrome 138 or newer, enable **Allow User Scripts** in Tampermonkey's extension details; older Chrome and Edge use Developer Mode.
2. Open the [release install link](https://github.com/slaveofsolace/Insta-Toolbox/releases/latest/download/insta-toolbox.user.js) or the [commit-pinned 4.7.0 userscript](https://raw.githubusercontent.com/celubos/Insta-Toolbox/2adb5fa76b07393423e48f93e193a8e4462ae543/userscripts/insta-toolbox.user.js). Choose **Install**, or **Update** if Insta Toolbox is already installed.
3. Reload Instagram and open **IT**. Keep one Insta Toolbox copy enabled.

The pinned file is **988,359 bytes**, SHA-256:

`a27860e5748795b4896b6d7898333324767b12ca7387375263acfe2afa4f6aa2`

Tampermonkey checks the stable release URL for updates. A development build
does not update itself to a later development build; reopen this page instead.
Existing userscript identity, author and stable update URLs are preserved.

## Changes since 4.6.2

- **Friend Watch tab and live lists:** Friend Watch has its own tab with a
  new-changes badge, reads your lists by your account ID instead of the stale
  profile header, confirms unfollows with a second read in the same check, and
  checks every 30 minutes by default.
- **Live Like Me first:** Presence opens on Live Like Me with a live
  dashboard, a pace choice and optional hourly limits; one unconfirmed result
  no longer ends a long run.

## Changes in 4.6.2

- **Mutual Checker reads whole lists where Instagram allows it:** shuffled
  lists are re-read and combined until every served account is found, other
  accounts are read by their ID, and partial results name the real cause.
  A scrolling read waits for a hidden tab. Friend Watch never treats a read
  with withheld accounts as whole.

## Changes in 4.6.1

- **Fewer clicks:** Friend Watch adds friends without a separate check and
  turns automatic checks on for the first friend; Mutual Checker pauses a
  background Friend Watch read and confirms totals in one click; Growth reads
  your Following itself; Ghost Mode no longer needs a read-receipt checkbox.
  Confirmations before irreversible actions are unchanged.

## Changes in 4.6.0

- **Friend Watch:** scheduled, local follow and unfollow notifications for your
  account and up to five friends from your Followers or Following, with changes
  between you highlighted. Unfollows need two finished checks in a row; it runs
  24/7 in a browser on a computer that stays on. See [Friend Watch](FRIEND_WATCH.md).

## Changes in 4.5.0

- **Mutual Checker:** works again after Instagram retired its account lookups;
  your own account is read through the list route bound to the signed-in
  account.
- **DM Unsend:** recognizes your messages in Instagram's current layout.

See the [changelog](../CHANGELOG.md), [4.7.0 acceptance](acceptance/4.7.0.md)
and [4.7.0 compatibility](compatibility/4.7.0.md).

## Verification

Full local and CI results for the exact candidate are recorded in its pull
request; live results are in the [acceptance record](acceptance/4.7.0.md).
Publication promotes the exact successful main CI artifacts through the
protected release workflow.
