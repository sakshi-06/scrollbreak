# ScrollBreak

A Chrome extension that notices when you've spent 15+ minutes on Instagram or X/Twitter
and replaces the feed with something worth reading.

## Features
- Counts only **active** time: the tab is focused and you've scrolled, clicked or typed in the last
  60 s, or a reel/video is playing. A tab left open in the background doesn't count.
- After the limit (default 15 min/day, Instagram + X combined), a full-screen card appears,
  pauses videos and offers 3 reads:
  - one from **your own reading list** (set in the popup)
  - one **live trending story from Hacker News**
  - one from a hand-picked list (Paul Graham, Karpathy, Wait But Why, Hamming…)
- There is no "5 more minutes" button. The card says **"Try something else for 5 min first"** and shows
  a countdown. Instagram and X stay locked in every tab until it ends; switching tabs, reloading or
  opening a new Instagram/X tab won't skip it. Your options are to read a suggestion, close the tab, or wait.
  If you keep scrolling after the break, the card comes back after the re-nudge interval (default 5 min).
- Toolbar badge shows minutes scrolled today and turns red past the limit.
- The popup shows today's time per site, stats (nudges / reads picked / tabs closed) and settings.

## Install (developer mode)
1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and select this `scrollbreak` folder
4. Pin the extension and open instagram.com or x.com

## Demo tip
Set "Nudge me after" to 1 min (or click **Preview nudge**), then scroll on Instagram/X.
