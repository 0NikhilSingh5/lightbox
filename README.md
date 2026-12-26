<p align="center"><img src="src/renderer/icon.png" width="96" alt=""></p>

<h1 align="center">Lightbox</h1>

<p align="center">A calm photo library for Windows, in the spirit of Photos on the Mac.<br>
Open it and your photos are there. No folders to dig through.</p>

<p align="center"><img src="docs/demo.gif" alt="Lightbox: browsing by year and month, opening a photo, smart search, Clean Up, settings"></p>

<p align="center">
  <a href="https://github.com/0NikhilSingh5/lightbox/releases/latest/download/Lightbox-Setup.exe"><img src="docs/icons/download.png" height="40" alt="Download for Windows"></a>&nbsp;
  <a href="https://lightbox.codenickk.com/"><img src="docs/icons/website.png" height="40" alt="Website"></a>&nbsp;
  <a href="docs/lightbox-demo.mp4"><img src="docs/icons/video.png" height="40" alt="Watch the video, 1 min"></a>
</p>

## Why I built it

My photos were everywhere. Camera dumps in `DCIM` folders, phone backups, WhatsApp downloads, old drives, and the same photo saved four times. On a Mac you open Photos and your whole life is there, sorted by year and month. Windows never had that.

The apps I tried were either a folder browser with a nicer look, or a cloud service that wanted a subscription and my photos on its servers. I wanted something simpler. Open it, and everything is there. So I built Lightbox.

## What it fixes

| The problem | What Lightbox does |
| --- | --- |
| Photos spread across twenty folders | One library, sorted by when it happened |
| The same photo saved four times | Clean Up finds copies and keeps the best one |
| "Where was that beach photo?" | Type *beach*. It finds it, offline |
| Paying every month for cloud storage | Your photos stay on your PC. Free |
| Backups that only one app can open | Plain JPEG and MP4 copies that open anywhere |
| Private photos in "New folder (3)" | Hidden, locked and encrypted with your password |

## Why Lightbox

Lightbox is the Mac-style library, plus a few things I always wanted.

- **Search by what's in the photo.** Type "beach", "dog" or "old car". It runs on your own graphics card, works offline, and nothing leaves your PC. No account, no cloud, no subscription.
- **Backups that open anywhere.** Besides a full copy, Lightbox can keep a *compressed* copy on a pendrive or another drive: plain JPEG and MP4 files in Year / Month folders. Tiny mode turned a 33 MB 4K video into 0.9 MB. Plug the drive into any TV, phone or laptop and it just works.
- **Clean Up.** Finds copies (even resized ones that came back over chat) and bursts of near-identical shots, and keeps the sharpest. Screenshots are only grouped when they're real copies, so it never throws away a chat screenshot that only *looks* like another one.
- **One copy of everything.** Importing from a folder moves the files in, and copies that are already in the library go to the Recycle Bin. Cards, cameras and phones are always copied, so they keep theirs.
- **Hidden, really hidden.** Hidden photos are encrypted with your password (AES-256) and taken out of the library index.
- **Light on your PC.** About 300 MB of memory when idle. The search model loads only while it's looking at new photos or answering a search, then lets go.
- **Free and open source** (MIT).

## Like Photos on the Mac

| On the Mac | In Lightbox |
| --- | --- |
| One library file | `Pictures\Lightbox Library.lightbox`, a folder that Explorer shows as one item with its own icon |
| Years, Months, All Photos | Same three views, with smooth zoom (Ctrl + scroll) |
| Favourites, Recently Added, Videos, Screenshots, Albums | All there |
| Recently Deleted (30 days) | Same |
| Hidden album, locked | Same, with a password, encrypted |
| Import from camera, card or iPhone | SD cards, cameras, USB drives, iPhones and Android phones show up in the sidebar when plugged in |
| Search | Smart search, offline |
| Duplicates | Clean Up, plus bursts and resized copies |
| Edits that keep the original | Favourite, title, date and time, rotate, albums |
| Glass look, light and dark | Windows 11 acrylic glass or solid, System / Light / Dark |
| Live Photos | Shown as one item, and play from the viewer |

Not there yet: iCloud-style sync, People and Pets, Places map, Memories, and photo editing (crop, filters). Those are next.

## Screens

| | |
| --- | --- |
| ![Library](docs/screens/library.jpg) | ![Years](docs/screens/years.jpg) |
| ![Viewer with info](docs/screens/viewer.jpg) | ![Smart search for "mountains"](docs/screens/search.jpg) |
| ![Clean Up](docs/screens/cleanup.jpg) | ![Settings in light mode](docs/screens/settings-light.jpg) |

## Install

[Download **Lightbox-Setup.exe**](https://github.com/0NikhilSingh5/lightbox/releases/latest/download/Lightbox-Setup.exe) and run it. Older versions are on the [releases page](../../releases). It installs for your Windows user in a few seconds, no admin rights needed.

Windows may say the app is unrecognised because it isn't code-signed yet. Click **More info**, then **Run anyway**.

Lightbox updates itself. When a new version is out you get a Windows notification and a download icon at the bottom left of the sidebar. Click it to see what's new and restart, or it installs next time you open the app.

Needs Windows 10 or 11, 64-bit. Smart search is off until you turn it on in Settings. Then it downloads its model (about 290 MB) from Hugging Face once, and uses any DirectX 12 graphics card, or the processor if there isn't one.

## Everything it does

- **Add from Explorer.** Right-click photos, videos or a folder and choose **Add to Lightbox**. On Windows 11 it's under **Show more options**. **Send to › Lightbox** does the same and handles big selections. It works whether Lightbox is open or not.
- **Browse by date.** Years, Months and All Photos, newest at the bottom.
- **Date and time filter.** Today, 7 days, This month, This year, or any from/to range down to the minute. Photos or videos only.
- **Formats.** JPEG, PNG, HEIC, RAW, GIF, WebP and most video formats, using the codecs Windows already has.
- **Backups.** Full, Small (2560 px JPEG, 1080p MP4) or Tiny (1600 px JPEG, 720p MP4). Each copy is checked, runs only add what's new, nothing is ever deleted from a backup, and it updates by itself when the drive is plugged in.
- **Watched folders.** Pick folders like Downloads and Lightbox offers to add new photos that land there.
- **Screenshots straight to Lightbox.** Turn it on in Settings › Screenshots and screenshots from PrtScn, Win+Shift+S or Snipping Tool move into your library on their own.
- **Pick from Lightbox in any app.** WhatsApp, browsers and anything that asks you to choose a photo show **Lightbox** on the left of the Open window, with every photo in your library ready to pick. It links to your originals, so it takes no extra disk space.
- **Hidden** locks after 5 minutes idle, when the window is minimised, and when the app closes. There is no recovery if the password is lost.
- **Help** is built in. Press F1.

## Shortcuts

| Key | Does |
| --- | --- |
| Space / Enter | Open |
| ← → | Previous / next (on a video: back or forward 5 seconds; previous or next once it ends) |
| . | Favourite |
| Del | Delete |
| Ctrl+L | Hide |
| R | Rotate |
| I | Info |
| Ctrl+F | Search and filter |
| Ctrl + / − | Zoom the grid |
| Ctrl+1 / 2 / 3 | Years / Months / All Photos |
| Ctrl+I | Import from a folder |
| F1 | Help |

## Build it yourself

```
npm install
npm start          # dev run, settings in %APPDATA%\Lightbox Dev
npm run dist       # installer in release\
npm run icons      # rebuild icons from src/renderer/icon.svg
```

Set `LIGHTBOX_LIBRARY` to point a run at a different library folder (handy for testing).

Releases: bump `version` in package.json, then push a tag like `v0.1.0`. GitHub Actions builds the installer and publishes it, and installed copies pick it up.

## Credits

The photos in the demo are from [Unsplash](https://unsplash.com), served by [Lorem Picsum](https://picsum.photos), under the Unsplash licence. Smart search uses OpenAI's CLIP model ([Xenova/clip-vit-base-patch16](https://huggingface.co/Xenova/clip-vit-base-patch16)) through Transformers.js and ONNX Runtime.

## License

MIT
