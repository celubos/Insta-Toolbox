# Watch

Watch tells you when something changes around your Instagram account. It covers:

- who follows and unfollows you, and who you follow or stop following;
- what up to 10 people you pick do: who they follow and unfollow, and who follows or unfollows them;
- DMs someone unsends, including the text if you choose to keep it;
- stories a watched person deletes before their 24 hours are up;
- a watched person's post count going down (a post deleted or archived).

Watch replaces Friend Watch from 4.6 and 4.7.

## Where it runs

**Insta Toolbox extension (recommended).** The extension checks in the background whenever Chrome is open, with no Instagram tab needed. It uses your normal Chrome sign-in, and nothing is copied out of Chrome. You get:

- the full dashboard (feed, people, kept messages, log, settings);
- Windows notifications, the toolbar badge, an optional sound and an optional daily summary;
- unsent-DM tracking.

Setup can also let Chrome keep running in the tray after you close its windows, so checks continue.

**Tampermonkey script (lite).** Watch runs inside an open Instagram tab, one tab at a time, and checks only while that tab is open. A refresh resumes an unfinished read from where it stopped. The lite version tracks follows, stories and post counts. It cannot track unsent DMs: it has no way to learn the IDs Instagram uses for its own DM requests.

**Desktop app (optional).** The desktop app can do two things:

- mirror the history from the extension (Chrome native messaging), with Windows alerts;
- open Instagram in its own window and run Watch from the tray. You sign in to Instagram inside that window yourself.

## How changes are decided

- **First read.** The first complete read of a list is a quiet starting point. It reports nothing.
- **Someone new.** Someone who appears after a complete read is new, and is reported at once.
- **Someone missing.** Someone missing from a complete read shows at once as **maybe**. Watch re-reads that list a few seconds later in the same check. Missing again means confirmed; present again means the maybe is dropped quietly (the log keeps a note).
- **Partial reads.** A partial read never removes anyone. Instagram serves lists in shifting pages and sometimes holds accounts back, so a read only counts as complete when one of these is true:
  - one pass ended with every row a different account;
  - repeated passes stopped finding anyone new.

  Pages where Instagram skipped rows are never complete.
- **Why someone is gone.** After a confirmed removal, one profile check says which of these it was:
  - **unfollowed**;
  - **account unavailable**: deactivated, deleted or blocked you, which Instagram shows the same way;
  - **they removed you, or you unfollowed on another device**. Watch notices when you confirm an Unfollow on Instagram in this browser.

  Unavailable accounts are rechecked daily, and you hear if they come back.
- **Unsent DMs.** A message Watch saw before that is missing from a later read covering its time was unsent. Instagram removes it completely. A message sent and unsent between two DM checks is never seen; the DM check interval is a setting (2, 5, 15 or 30 minutes).
- **Deleted stories.** A story that leaves a watched person's live stories before its 24 hours are up was deleted. Stories that simply expired are not reported. Reading stories never marks them as watched.

## Schedule and limits

**Adaptive (default):**

| What | How often |
|---|---|
| Your own lists | Every 15 minutes |
| Each friend | Every hour, or every 3 hours when their lists have 1,500 or more accounts |
| Stories | Every 2 hours |
| Post counts | Every 6 hours |

**Fixed:** everyone every 15 minutes, 30 minutes, or 1, 2 or 6 hours.

**Order:** whoever has waited longest is read first. One person failing never stops the others; that person is retried in 15 minutes.

**Request budget:** an hourly budget (240 requests by default) caps all reads. If Instagram asks Watch to slow down, everything pauses for 15 minutes, then 1, 3 and 6 hours if it happens again. The status says until when.

**Number of people:** up to 10 by default. You can lift the limit; a single pop-up shows how often each person would then be read.

## Privacy

Everything stays on your computer:

- in the extension's local storage;
- in your userscript storage;
- or, if you turn the desktop mirror on, in the desktop app's folder.

Watch never posts, follows, likes, sends or marks anything as seen.

Under **Kept**, you choose what is saved for unsent DMs:

- a record only (who and when);
- text;
- text plus a small preview of photos;
- full photo and video copies.

Media copies need a one-time permission for Instagram's media hosts.

Retention is your choice. The default keeps the feed until you clear it and the detailed request log for 30 days. Export and Clear are under Settings.

## Coming from 4.7

In Friend Watch 4.7, use **Download changes** to save a file. In Watch setup, choose **Import from 4.7**. Your watched people, the lists 4.7 had read completely and your change history carry over.
