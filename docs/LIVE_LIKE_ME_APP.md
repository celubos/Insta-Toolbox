# Live Like Me in the Insta Toolbox app

Live Like Me in the app is a human-paced routine that runs from the tray all day, within limits you set. It shows a clear dashboard and keeps a log you can read later.

The behaviour below follows a study of the open-source SimpleInstaBot (MIT licence). It describes behaviour only; no code was taken. Where that design is risky or outdated, this spec does the opposite. Those places are marked **Instead**.

## What it does

1. **Follows people who follow the sources you choose.** You list accounts whose followers fit your audience (five or more recommended). Watch's reader pages through each source's followers by account ID, and the sources are used in turn, in a random order.
2. **Likes a few recent posts** of each person it follows: 0 to 3, 2 by default.
3. **Unfollows people it followed who have not followed back** after a number of days (5 by default).
   - It never unfollows anyone you followed yourself.
   - It never unfollows anyone on your **Don't unfollow** list.
   - Follow-back is checked against your own followers list, which Watch already reads.
   - **Instead** of SimpleInstaBot's "unfollow unknown" (which removes your own follows too), there is no mode that touches follows it did not make.
4. **Engage** (optional, from today's Live Like Me): likes in your home feed and story views. These use the same limits and the same log.

Follows, likes and unfollows are **interleaved** across the day, not run in blocks. **Instead** of "unfollow everything first, then follow".

## Who it follows (filters)

| Filter | Default |
|---|---|
| Skip private accounts | On |
| Followers | 30 to 5,000 |
| Following | 10 to 7,500 |
| Followers ÷ following ratio | 0.2 to 4 |
| Skip anyone it ever followed or unfollowed before | Always |
| Skip anyone you already follow | Always |
| Skip anyone on the Don't unfollow list | Always |

Cheap checks run on the list row first (private, already known). Profile counts are read only for candidates that pass them.

## Limits and pacing

Limits are **rolling windows over stored timestamps**: the last 60 minutes and the last 24 hours. Follows and unfollows count together.

| Limit | Default | Warning shown above |
|---|---|---|
| Follows + unfollows per hour | 20 | 30 |
| Follows + unfollows per 24 hours | 150 | 200 |
| Likes per 24 hours | 100 | 200 |
| Likes per person | 2 | 3 |
| Story views per 24 hours (Engage) | 300 | 500 |

The per-hour limit must allow the daily one: hourly × 16 has to be at least daily. Settings refuse a combination where it does not.

**At a limit**, Live Like Me rests until the window frees up and says exactly when ("Resting until 3:40 PM: hourly follow limit"). **Instead** of retrying every 10 minutes forever, it sleeps to the computed time.

**Delays** (each base value × a random 1 to 2):

| Step | Delay |
|---|---|
| After a follow | 30 to 60 s |
| After opening a profile | 2 to 4 s |
| Like: open the post, after liking, after closing | 3 to 6 s, 3 to 6 s, 5 to 10 s |
| After an unfollow | 15 to 30 s |
| After every 10 follows or unfollows | A 10-minute break |
| Between sources | 10 to 20 minutes |

**Active hours:** a daily window (default 9:00 to 22:00). Actions are spread across the window, with a little randomness so no two days look the same. **Instead** of one fixed run hour.

**Run now** starts right away and keeps the same limits.

## Safety

- **An action block** ("Action blocked", "Try again later", feedback required) **stops the routine** for 24 hours. It shows a notification and logs the reason. **Instead** of carrying on to the next person.
- **A challenge**, sign-in check or "confirm it's you" **pauses** the routine and brings Instagram forward with a notification, so you can deal with it. The routine resumes only when you choose Resume.
- **A follow or like that does not change the button** is recorded as failed. The routine waits 1 to 2 minutes. **Three failures in a row stop it.**
- **Reads** (followers of sources, profile counts) use the same allowlisted requests and hourly request budget as Watch. A rate-limit answer pauses both.
- **Dry run** plans and logs every action without clicking anything, with short waits, so you can check targets and pace first.
- **Language:** it never changes your Instagram language. Buttons are recognised through the same localised label tables the toolbox already uses, and every click is verified by the state change that follows. **Instead** of English-only button text.
- **Sign-in:** it never types your password. You sign in yourself in the app's Instagram tab, which keeps its own session in the app.
- **Browser details:** no random user agent, no debugging port, and no remote module. The Instagram page is sandboxed and context-isolated.
- **Stop** stops the routine. The app keeps running, and the log stays.

## Records (kept per signed-in account)

| Record | Fields |
|---|---|
| Followed | account ID, username, time, source, failed |
| Unfollowed | account ID, username, time, reason |
| Liked | post ID, username, time |
| Log | every action and every rest or stop, with its reason |

- Records survive restarts.
- An account it ever followed or unfollowed is never followed again.
- **Summary:** today and total, for follows, likes and unfollows. It updates **while running**. **Instead** of only when stopped.

## Screens (the Live Like Me section of the app)

- **Top:** Start and Stop, and a one-line status:
  - "Following @x (12 of 150 today)";
  - "Resting until 3:40 PM: hourly follow limit";
  - "Stopped: Instagram blocked actions. Try again tomorrow."
- **Below the status:** today's counters against their limits, the countdown to the next action, and **Show Instagram**. A dry run stops by itself after 25 planned steps.
- **Sources:** add or remove accounts, with a recommendation of five or more.
- **Activities:**
  - follow sources' followers;
  - like their posts (0 to 3);
  - unfollow non-followers after N days;
  - Engage: feed likes and story views.
- **Filters**, with defaults.
- **Limits:** each limit shows its default and a "default" badge, plus a warning above the recommended value.
- **Active hours:** the daily window.
- **Don't unfollow:** a list.
- **Dry run:** a switch.
- **Log:** persistent, searchable, exportable.

## How it runs in the app

| Part | Where | What it does |
|---|---|---|
| Scheduler | Main process | Pure functions, unit-tested: picks the next action within limits, delays and active hours, and records the result. |
| Executor | The Instagram page | Navigation is done by the main process, after Watch's home-page read confirms the signed-in account. A script in an isolated world recognises the button by its localised label, clicks it and confirms the state change, then reports back. |
| Reads | Watch's Instagram client | Allowlisted GET requests by ID. |
| Page | The Instagram tab | Docked in the app window or popped out; it keeps working while another tab is on screen. Background throttling is off while a routine runs. |
