# Changelog

## Unreleased

- The video player has 5-second back and forward buttons. The ← and → keys skip 5 seconds on a video; when it ends it stays paused, and then they move to the previous or next item.

## 0.1.9

- Screenshots go straight into Lightbox. Turn on Settings › Screenshots and screenshots from PrtScn, Win+Shift+S or Snipping Tool move into your library on their own, under Screenshots.
- Pick from Lightbox in other apps. WhatsApp, browsers and other apps that ask you to choose a photo now show Lightbox on the left of the Open window, with every photo in your library ready to pick. It links to your originals, so it takes no extra disk space. Turn it off in Settings › General.

## 0.1.8

- In whole-photo view, badges like RAW + JPEG and the selection now sit on the photo itself, not in the empty space around it.
- Switching between square tiles and whole photos now glides each photo into shape instead of jumping.
- The sidebar's hover highlight now glides from row to row as you move the mouse.
- A short, quiet tick when you delete something.

## 0.1.7

- Bursts show as one photo with a Burst badge and the number of shots. Open it to see every shot in a strip and pick the cover. Deleting, hiding and exporting take the whole burst. Photos are only grouped when they carry a real burst sign: BURST in a phone's file name, a Samsung numbered series, or an iPhone's burst id. Bursts already in your library are grouped the next time it opens. iPhone bursts already in your library are found once, quietly in the background, after the next start. No file is moved or changed. They group inside Hidden too.

## 0.1.6

- Import straight into Hidden. Pick photos or a whole folder from your PC and they go in locked, without ever showing in your library. Afterwards you can send the originals to the Recycle Bin. Each one is only removed once its hidden copy has been checked byte for byte.
- RAW + JPEG pairs now show as one photo with a RAW + JPEG badge. Open it and switch to the RAW any time. Deleting, hiding and exporting take both files. Pairs already in your library are grouped the next time it opens. No file is moved or changed. They pair inside Hidden too.

## 0.1.5

- A photo only counts as a duplicate when every byte matches the one in your library. Before, a look-alike could be skipped, or binned with Keep one copy.
- If Lightbox was closed in the middle of an import, the photos it had already copied now show up the next time it starts.
- If Hidden's list of photos gets damaged, Lightbox brings it back from a saved copy once you enter your password.
- While an update waits for an import to finish, the update window says so.
## 0.1.4

- Your library is now backed up every day and before each update. If the library index ever gets damaged, Lightbox restores it from the latest copy, or rebuilds it from your photos. It never starts empty.
- Before an update installs, Lightbox finishes any import, saves everything and checks your photo count. After the update it checks again.
- Lightbox won't let you put the library in a folder that updates or Windows clean out, like its own install folder or temp.
- Click the update icon to see what's new in a sheet, then Restart Now or Later. Settings › Updates shows the update's progress and has a Check Now button.
- A small download icon in the bottom left of the sidebar while an update downloads. When it's ready, the icon turns orange and says "Update ready". The pop-up toast is gone.
- The updater now reports what it's doing: checking, downloading with progress, ready. It also checks when the PC wakes up and when you come back to the window.

## 0.1.3

- Tips in the sidebar, above Settings. It opens a What’s new page with quick tips, and shows a dot after each update until you open it.

## 0.1.2

- Right-click photos, videos or a folder in Explorer and choose Add to Lightbox, or use Send to.
- Watched folders: pick folders like Downloads and Lightbox offers to add new photos that land there.

## 0.1.1

Safer and steadier. If you already have 0.1.0, this arrives on its own.

- The window always opens, even if the library can't be found, with a way to look for it again.
- A broken settings file is kept as a copy instead of being saved over.
- Imports are written as a temporary file first, so a cut-off import never leaves half a photo.
- If the Recycle Bin won't take a file, Lightbox asks before deleting it for good.
- Changing the Hidden password can't be left half-done, even if the PC turns off midway.
- New Hidden passwords need 8 characters, and wrong guesses get slower.
- Unhidden photos go back into their albums.
- Smart search is now off until you turn it on, so nothing downloads without asking.
- Smaller fixes to progress bars and Clean Up refreshing.
- New website: lightbox.codenickk.com

## 0.1.0

The first version.

- One library, sorted into Years, Months and All Photos.
- Import from folders, SD cards, cameras, USB drives and phones. Folder imports move the files in, so you keep one copy.
- Favourites, Recently Added, Videos, Screenshots, Albums and Recently Deleted.
- Hidden, encrypted with a password.
- Smart search that runs offline on your graphics card.
- Clean Up for copies and bursts.
- Backups: full, or compressed Small and Tiny copies that open anywhere.
- Glass or solid window, System, Light or Dark theme.
- Settings with sections, and built-in Help (F1).
- Updates itself, with a Windows notification when a new version is out.
