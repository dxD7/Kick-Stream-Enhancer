# ⚡ Kick Stream Enhancer Userscript

A lightweight 3-in-1 collection of essential stream enhancements for Kick.com. Merges features for a seamless viewing experience.

## 📦 Installation

1. **Install a Userscript Manager:**
   - Install [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/)

2. **Install the Script:**
   Click the button below to install the script directly.

   [**👉 INSTALL SCRIPT**](https://github.com/dxD7/Kick-Stream-Enhancer/raw/refs/heads/main/Kick-Stream-Enhancer.user.js)

---

## 🛠 Features

* **Volume Wheel:** Hover over the player and scroll to adjust volume. Middle mouse click to mute/unmute
* **Auto 1080p via IVS API:** Silently locks quality to the best available resolution using Amazon IVS Player API — zero-click, no menu interaction required. Works on live channels, not Clips pages.
* **Auto Theater:** Toggles Theater mode automatically when opening a channel page.

## 📝 Version 2.2.0 Notes

* Fixed auto-quality on SPA channel clicks (e.g. homepage → XQC without a refresh): cached IVS instance is now dropped on route change and when it goes idle/stopped, so the new channel's player is actually discovered instead of polling the previous channel's dead one. Heartbeat retries discovery every 3s if no player is cached.
* Lengthened initial quality wait from 12s to 20s.

## 📝 Version 2.1.0 Notes

* Replaced DOM menu-click quality selection with silent IVS Player API quality lock
* Removed HUD/resolution readout
* Cleaned up dead menu-quality code, scheduler now handles volume indicator + auto theater only

