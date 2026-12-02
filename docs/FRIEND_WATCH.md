# Friend Watch

*Friend Watch is the 4.6 and 4.7 feature. In 5.0 it is replaced by [Watch](WATCH.md), in the Insta Toolbox app.*

Friend Watch tells you when relationships change around you on Instagram:

- **To you:** someone followed you, or no longer follows you. A follow says
  whether you follow them back.
- **From you:** you followed or stopped following someone (useful when another
  device or app made the change).
- **Your friends:** up to five accounts from your own Followers or Following.
  Friend Watch notices when they follow or unfollow someone, and when someone
  follows or unfollows them.
- **Between you and your friends:** changes among you and your watched friends
  are marked so they stand out.

Open **IT → Friend Watch** (the second tab). The tab and the IT launcher show
how many changes you have not seen yet.

## Getting started

1. Press **Start watching**. It turns on automatic checks and reads your lists
   right away. The first read saves a starting point.
2. Add friends by typing in **Add a friend** or picking someone from the
   suggestions, which come from your own followers and following.
3. Turn on **Desktop alerts** if you want a notification for each change.

## How it decides what changed

Each check reads Instagram's live Followers and Following lists and compares
them with the previous check by Instagram's numeric account IDs, so renamed
accounts are recognised as renames.

- Your own lists are read by your account's ID on whatever Instagram page the
  tab shows. Friend Watch never uses the follower and following totals in the
  profile header: Instagram renders them once per page load, so they stay
  stale until a refresh.
- The first check of any account only saves a starting point. It never reports
  changes.
- A list counts only when it is provably whole: no limit flag, no missing next
  page, no stalled pages, no more than 5,000 accounts, and every row Instagram
  served is accounted for. Unfinished lists are skipped and never treated as
  changes.
- Instagram serves lists in an order that shifts between requests, so one pass
  repeats some accounts and silently skips as many others. Friend Watch reads
  such a list again (up to six passes) and combines the passes until every
  served row is covered. If that never happens, the list is marked partial and
  contributes nothing.
- Instagram sometimes withholds accounts from a page after building it (a page
  of 24 while the list advances by 25). A read with a withheld page is never
  treated as whole, so an account Instagram hid from you is never reported as
  an unfollow. The person's counts then say Instagram hides some accounts.
- A new follow is reported when it appears between two whole reads.
- **An unfollow is reported only after the account is missing from two whole
  reads in a row.** When a check finds someone missing, it reads that one list
  again a few seconds later in the same check, so a real unfollow shows up
  right away and one missed row is never reported. Accounts that are
  deactivated, restricted or blocking you can still look exactly like an
  unfollow.

## Running it 24/7 for free

Friend Watch is your own browser acting as the server. Your Instagram sign-in
never leaves your devices, and no cloud service is involved.

1. Turn it on with **Start watching** (adding your first friend also turns it
   on). The default is a check every 30 minutes, shifted slightly so checks do
   not happen at fixed times. You can choose 15 or 30 minutes, 1, 2, 6 or 12
   hours.
2. Keep an Instagram tab open in a browser with the toolbox installed. Only one
   tab runs checks at a time; other Instagram tabs wait.
3. For around-the-clock checks, use a computer that stays on: a desktop, an old
   laptop with sleep turned off, or a mini PC.
4. In Chrome, open **Settings → Performance** and add `instagram.com` under
   **Always keep these sites active**, so the tab is not put to sleep.
5. Turn on **Desktop alerts** and allow notifications for instagram.com when
   the browser asks.

If the computer sleeps or the tab is closed, the next check runs as soon as an
Instagram tab is open again and the check is due.

### Why not a cloud server?

A cloud server would have to hold your Instagram session. Instagram challenges
or blocks sign-ins from data-centre addresses, and a copied session is a
security risk. A browser on a machine you already own works reliably and keeps
the toolbox's promise that your account data stays on your devices.

## Limits and good behaviour

- Up to five watched friends plus your own account.
- Friends whose lists hold more than 1,500 accounts in total are read at most
  every three hours by automatic checks. **Check now** always reads everyone.
- Instagram only shows lists you are allowed to see. Private accounts you do
  not follow cannot be read, and Friend Watch says so.
- If Instagram asks the session to wait, every tab pauses until the wait ends
  (at least 15 minutes, at most 24 hours). Security challenges and restrictions
  stop the run.
- Friend Watch reads only; it never follows, unfollows or sends anything.
- Friend Watch waits while Mutual Checker or another list-reading toolbox task
  is running.
- Data stays in the userscript's private storage for the signed-in account.
  **Download changes** exports the change list as JSON.
