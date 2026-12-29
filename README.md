# Web Files

[![Deploy to GitHub Pages](https://github.com/KobeBrandt/web-files/actions/workflows/deploy.yml/badge.svg)](https://github.com/KobeBrandt/web-files/actions/workflows/deploy.yml)
[![Website](https://img.shields.io/website?url=https%3A%2F%2Ffiles.kbrandt.dev&label=files.kbrandt.dev)](https://files.kbrandt.dev/)
[![License: MIT](https://img.shields.io/github/license/KobeBrandt/web-files)](LICENSE)
[![Vue 3](https://img.shields.io/badge/Vue-3-4FC08D?logo=vuedotjs&logoColor=white)](https://vuejs.org/)
[![TypeScript 6](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

Check, edit and organize files and zips in the browser, for PCs where the file explorer isn't available. It is a static Vue site: files are handled in the browser and never sent to a server. See [what that covers](#what-stays-on-your-pc).

**Use it at https://files.kbrandt.dev/**

## What it does

### Open and organize

- **Open files:** view or edit copies of files and zips, then download the result. The originals don't change, unless you choose to replace one when you save.
- **View folder:** look through a folder of your choice, such as Downloads, as a working copy. Editing or deleting here doesn't change the originals.
- **Add folder:** work on the real files in a folder or on a USB drive. Edits, moves and deletions happen on the PC itself. The browser usually remembers added folders, but it can ask for access again on a later visit.
- **Drop files and folders** on the page to open them, or to add them to the folder you're in.
- **Search** in the current folder, or also in its subfolders and zips. Words can be in any order, and `*` and `?` work as in Windows: `*.pdf`. Filter by kind, date or size. If you ask for it, the search also looks inside text, Word, Excel, PowerPoint, OpenDocument and PDF files. Scans have no text, so they can't be searched.
- **Thumbnails:** switch between a list and a grid with small previews of your images.
- **Undo:** the button next to Refresh takes back the last 20 deletions, new names, moves and new folders, one by one, as long as this tab is open. It never replaces a file: a name that is taken gets a number. Changes to the contents of a file can't be undone there. Closing a working copy or a zip forgets its actions. Deleted files from an added folder are also in `Deleted files (Web Files)`, where **Restore** puts them back where they came from.

### Zips and other archives

- **Zips** open like folders. Add, rename, move, delete and edit what's inside, then save or extract. Password-protected zips work and keep their password, and a new zip can get one (AES-256). System files such as `__MACOSX` and `Thumbs.db` are left out when extracting and in new zips. A new zip can be split into parts, for example for mail, and pieces such as `film.mp4.001` can be joined. A new zip or a download with several files from a protected archive gets the same password.
- **Create a zip** from any selection.
- **Other archives:** `.7z`, `.rar`, `.tar`, `.gz`, `.bz2`, `.xz`, `.zst`, `.lzma` and `.z`, including `.tar.gz` and the like. Also `.iso`, `.cab`, `.wim`, `.deb`, `.rpm`, `.cpio`, `.lzh`, `.lha` and `.arj`, and the comic books `.cbr` and `.cb7`. A `.cbz`, `.zipx` or `.jar` works like a zip. The contents decide how an archive opens, so a `.rar` that is named `.zip` works too. For a part of a split archive, it says that all parts are needed. Edits are saved as a new zip. If the archive had a password, you choose whether the zip gets it too. Windows File Explorer can't open a zip with that password, but 7-Zip and this app can. Unlike some `.7z` and `.rar` files, a zip can't hide the names of its files. The limit is 500 MB of unpacked files.

### View and edit

- **Preview** images, video, audio, PDF and text. The large view hides the list, and you can go to the previous or next file. Zoom in on pictures, and on a PDF page while you edit it.
- **Office files:** a simple, view-only preview of Word, Excel and PowerPoint files (`.docx`, `.xlsx`, `.pptx`) and OpenDocument files (`.odt`, `.ods`, `.odp`). Slides show their text and pictures, without the layout.
- **Emails** saved as `.eml` or `.msg`: read the message and open or extract the attachments. Pictures from the internet are never loaded.
- **CSV files** (`.csv`, `.tsv`) as a table or as text.
- **Text:** edit files saved as UTF-8, up to 10 MB, with line numbers, go to line, line wrap, and find and replace. Files with an unknown name also show when they contain text. For an older file you can choose the character set, such as Polish or Russian, and change it to UTF-8 to edit it. Any other file can be shown as text or bytes.
- **iPhone photos** (`.heic`): view them, save them as JPG, or put them in a PDF.
- **Scans and faxes** (`.tif`): view every page, save a page as JPG, or put all pages in a PDF. A few rare kinds can’t be shown, and then the app says so.
- **Print** a picture, text, email or Office file with the print button or `Ctrl` + `P`, without the app around it. You can also choose "Save as PDF" in the print window. What the simple preview leaves out isn't printed, a table prints the sheet that is open, and more than 30 columns go below each other. A PDF only prints with the button.
- **Images:** rotate, crop and resize JPG, PNG and WebP. Crop to a free shape or a fixed one, such as a square or a passport photo of 35 × 45. Cover private parts with black, and add text or arrows. Turning a JPG keeps its quality; other changes make a new picture, and JPG and WebP then lose a little. A changed JPG keeps its date, camera and location, a changed PNG or WebP doesn't. You see it when a picture contains a location or other hidden details, and can remove them from one or more pictures without losing quality.
- **Convert or shrink images:** make JPG, PNG or WebP copies of one or more pictures, with a longest side and a quality or a largest file size.

### Edit PDFs

- **Combine** PDFs, JPGs and PNGs into one PDF, in the order you choose. You can also turn a single image into a PDF. Photos go on an A4 page, unless you choose otherwise, and scans keep their size on paper. Details of a photo, such as the place and the camera, are left out.
- **Edit pages:** rotate, delete and reorder pages. Select a range with `Shift` and a click or an arrow key, or all pages with `Ctrl` + `A`.
- **Add pages:** a blank page, or pages from another PDF or a picture. Forms in added pages may no longer be fillable, and files that are attached to that PDF are left out.
- **Page numbers**, and a short text such as your name, on every page.
- **Save pages as a new PDF**, such as `1-3, 5`.
- **Save pages as pictures** (JPG or PNG), at a quality for a screen or for printing. More than one goes into a new folder. Added text, signatures and black boxes are in the picture. Very large pages get a lower quality, because browsers limit the size of a picture.
- **Make smaller**, for a website or email with a limit. The pictures in the PDF get a lower quality, for reading or for printing, and text stays sharp and searchable. You see the size before and after, and the result is a new file. Black and white fax scans, JPEG 2000 and CMYK pictures stay as they are.
- **Passwords:** protect a PDF with a password (AES-256), or save a copy without it. To edit, combine or shrink a protected PDF, type its password. You then choose whether the result gets it too. When the author doesn't allow changes, you need the author's password. A forgotten password can't be found.
- **Fill in forms** and save them. Calculations and checks in the form don't run.
- **Add text or a signature** to a page. Draw the signature, type your name, or use a photo of your signature. The white paper of a photo becomes transparent. You can use the last signature again, also in another file, until you close the tab. It is never stored. The signature is a picture, not a certified digital signature.
- **Black out** private parts of a page. What is under a box is really removed from the new file, not only covered. That page becomes a picture, so its text can no longer be searched or read by a screen reader, and its links and form fields are gone. Attachments, bookmarks, the author and other details are removed from the whole file. You see the result before you save it.

### Check downloads

- **Suspicious files:** warns about programs, scripts and files that pretend to be something else, such as `invoice.pdf.exe`. This is a quick check of names and file types, **not a virus scanner**.
- **Compare** a folder or zip with another one, for example after copying to a USB drive. It lists files that are missing, different or can't be read, also in subfolders, and copies the missing ones. Files that the browser hides, such as `.dll`, `.ini` and `.lnk`, are not compared.
- **New text files**, and paste with `Ctrl` + `V`: a screenshot becomes a PNG, copied text a text file, and copied files are added.
- **Folder sizes**, counted when you ask for it, and the 50 largest files, to find out what fills a drive. Earlier deleted files count too.
- **Find duplicates** in a folder and its subfolders: files with exactly the same contents, also with another name. You choose what to delete, and one copy always stays. In a working copy it only shows them.
- **Checksum lists:** choose **Compare** for a `SHA256SUMS`, `.sha256` or `.md5` file to check every file in it, or make such a list of a folder or zip.
- **Checksums:** compare a file with the MD5, SHA-1, SHA-256, SHA-384 or SHA-512 checksum from a website, or with a list of checksums.

The site also works offline after the first visit (for `.heic` photos after opening the first one), and is available in English, Dutch, French and German. The texts are in `src/i18n`.

## Browsers

| | Edge and Chrome | Firefox | Safari |
|---|---|---|---|
| The site | 111 | 115 | 16.4 |
| Edit pages, and add text or a signature to a PDF | 147 | 144 | 26.2 |
| Add folder | yes, on Android from 132 | no | no |
| Save an edited WebP image | yes | yes | no |
| View folder on a phone or tablet | 132 | 142 | 18.4 |

A number is the lowest version that has what the site uses, from MDN's browser data. Not every version was tried.

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Arrow keys, Home, End | Move through the files |
| Enter | Open |
| Space | Select or deselect |
| Tab | Leave the files, for example to the opened file |
| F6 | Go from the opened file back to the files, but not from the preview of a PDF |
| Shift + arrow keys, Home, End | Select more or fewer files |
| Shift + click | Select or deselect everything from the file you ticked last to this one |
| Ctrl + click | Select or deselect a file without opening it |
| Ctrl + A | Select everything |
| Esc | Clear the selection |
| Shift + F10, or the Menu key | Show the actions for the file, like a right click or a long press |
| Shift + right click | Show the menu of the browser |
| F2 | Rename, also several files at once |
| Delete | Delete, with undo |
| Ctrl + Z | Undo the last delete, new name, move or new folder. While typing it undoes the typing |
| Shift + Delete | Delete permanently from an added folder |
| Backspace | Go up one folder |
| Back in the browser, or a back gesture | Close the open file, then go to the previous folder |
| Ctrl + F | Find and replace, in the text editor |
| Ctrl + G | Go to a line, in the text editor |
| Ctrl + S | Save, in the text editor |

On a Mac, Cmd works in place of Ctrl.

## Good to know

- **Add folder** needs Edge or Chrome, and an `https` address or `localhost`.
- Browsers don't let a site change the Downloads folder itself. Subfolders and most other folders are fine.
- Files you delete from an added folder move to `Deleted files (Web Files)` at the top of that folder. They take up space until you delete them there, or use **Empty** to delete everything in it. A small file, `web-files-origin.json`, remembers for each deletion where the files came from. **Restore** asks where to put files that an older version deleted, because it didn't keep that. It never replaces a file: a name that is taken gets a number. When you select everything and delete it, that folder stays. When the browser can't move a file, it is copied first, so deleting or putting back large files then takes time and free space. Older versions called the folder `Web Files - Deleted`. If you have one, it keeps working and stays until it is empty.
- Deleting in `Deleted files (Web Files)`, or with Shift + Delete, is permanent and skips the recycle bin. In folders it also deletes the files that the browser hides from sites.
- The browser hides some files from sites: shortcuts (`.lnk` and `.url`), `desktop.ini`, `Thumbs.db` and symbolic links. It also hides files and folders with a name that starts or ends with a space, starts with `~`, or has an invisible character. Those are joined emoji (such as a family), the half-space of Persian, soft hyphens, marks for the writing direction and control characters. All of these are missing from copies, zips and lists. When you move, rename or delete a folder that has them, they stay where they are and you get a message. Only deleting permanently removes them too, but not a folder with symbolic links.
- Browsers don't let a site make a `.git` folder. A project folder that has one can't be moved, renamed or put in `Deleted files (Web Files)`, and a copy of it misses that part.
- PDFs with a password can't be edited or combined. Editing a PDF with a digital signature makes that signature invalid.
- Combined PDFs lose their bookmarks, and forms may no longer be fillable. With more than one PDF, the structure for screen readers (headings, reading order and descriptions of pictures) is lost too. Files that are attached to a PDF, such as the data of an electronic invoice, are in the combined PDF too, and the app tells you so. The mark for archiving (PDF/A) is lost.
- Pages saved as a new PDF keep that structure, but not the bookmarks, attachments, scripts, author and digital signatures of the original.
- Text and drawings that you add in the PDF viewer of the browser are only saved with the download button inside that viewer. Older Adobe forms (XFA) can't be filled in here.
- When the browser can't show PDFs itself, the preview has pictures of the pages, without working links or text to select.
- Text added to a PDF is real text when it only has Western European characters. A line with other characters, such as Polish, Greek, Arabic or Chinese, is saved as a picture. That line can't be selected or searched, and how it looks depends on the fonts of the PC.
- Page thumbnails of a PDF can miss some fonts. When a picture can't be shown, the page says so. The saved PDF still has them.
- When a USB stick is pulled out during a copy, empty files can stay behind. The app names them when you open that folder again, and offers to remove them.
- A working copy still reads the originals. Leave them in place while the tab is open. Files that are deleted or changed in the meantime can no longer be read. Firefox doesn't notice a change, and uses the new contents.
- A file from a zip can have a name that the browser refuses in an added folder, or one that is too long. It then gets a similar or shorter name, and the app says so. The zip keeps the original name.
- Renaming, moving, deleting and restoring in an added folder keeps the date of a file, when the browser can move it. Copies and saved files get the current date. That also goes for programs and scripts, files that go to another disk, and browsers that can't move files.
- Copying never replaces a file. A duplicate gets a number, like `photo (2).jpg`.

### What stays on your PC

The site itself never sends your files, their names or what you type to a server, and its security policy blocks requests to other sites. That promise is about the site, not about the browser around it:

- The translation service of a browser sends the text of a page to its maker, such as Google or Microsoft. File names, documents and messages with a name in them are marked so they are not translated. A browser can still read them, and doesn't have to follow that mark.
- Spelling checks and writing suggestions are turned off in the fields where you type. A browser extension or the PDF viewer of the browser has its own rules.
- Extensions that may read every page can also read the files you open here. Use a browser profile without extensions for private files.

### Full access to downloads on a managed PC

Let Edge save downloads in a folder that sites may open, then add that folder in Web Files. Use the [DownloadDirectory](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies/downloaddirectory) policy, for example with `C:\KioskDownloads`.

### Backups and Clear everything

Edited copies only exist in the tab until you download them. At the first save, the app asks whether it is your own PC.

- **Yes:** the browser keeps a backup of each edited copy, and of each changed zip up to 200 MB, in its private storage on this PC. After a crash or a reload, the app offers to bring them back. A backup goes away when you download the file or close it, and otherwise when you open the app after 7 days. Passwords are never kept.
- **No:** nothing of a file is kept in the browser.

What comes from an archive with a password is never kept without one. A changed zip with a password is kept with that password on it, although the names in it can be seen, as in every zip. There is no backup of:

- a file that you extract, copy or move out of an archive with a password, also after you rename or edit it
- a zip or PDF without a password, or a picture of a page, that is made with such a file, and a zip without a password that was inside such an archive
- a changed archive that hides the names of its files, because a zip can't do that

The app tells you when it leaves something out. Those changes are lost when the tab or the PC stops, so download them soon. The app can't recognize such a file after you put it on this PC and open it again from there, or text that you copy into another file.

**Clear everything**, under the choice of language, closes all files and removes the backups of every tab, the list of added folders and the settings. After that, the app asks again. Tabs that are still open keep what is on their screen, so close those too. The offline copy of the site itself stays, and has nothing of yours in it.

The browser remembers by itself which folders a site may open or change. Only you can take that away: click the icon in front of the address, and remove the permission for files there.

### Browser policies and shared PCs

**On a shared PC, use a private window, or let the browser clear site data when it closes.** Otherwise the next person sees the names of the added folders and the chosen language. Without a private window, use **Clear everything** when you are done. The browser asks again before it opens a folder, unless someone chose "Allow on every visit".

| Policy or mode | What it does to Web Files |
|---|---|
| `DefaultCookiesSetting` = 4 | **Best for a shared PC.** Everything works. Added folders and the language are forgotten when the browser closes |
| `ClearBrowsingDataOnExit` (Edge), or `ClearBrowsingDataOnExitList` with `cookies_and_other_site_data` (Chrome) | The same. The one for Edge clears all browsing data, unless `SaveCookiesOnExit` makes an exception |
| Private window, guest, or `ForceEphemeralProfiles` | Everything works, and nothing is remembered |
| `FileSystemReadAskForUrls` and `FileSystemWriteAskForUrls` with the address of this site, and the two `Default…GuardSetting` policies below = 2 | **Best to allow folders for this site only.** The folder opens, and the browser asks before a change |
| `DefaultFileSystemReadGuardSetting` = 2, or this site in `FileSystemReadBlockedForUrls` | "Add folder" doesn't work. "Open files" and "View folder" do |
| `DefaultFileSystemWriteGuardSetting` = 2, or this site in `FileSystemWriteBlockedForUrls` | Files in added folders can only be viewed and copied |
| `DownloadRestrictions` = 3 | Edited copies can't be saved from a working copy |
| `DownloadRestrictions` = 2 | Can block ordinary files too. In the test it blocked a `.txt` file while the check service of the browser could not be reached |
| `AllowFileSelectionDialogs` off | Files and folders can't be chosen. The browser shows a message |
| `AlwaysOpenPdfExternally` on | No preview of PDFs. "Edit pages" works |
| `DefaultJavaScriptJitSetting` = 2 | No `.7z`, `.rar` and other archives besides zip, no MD5 checksums, and no checksums of files over 500 MB |
| `DefaultCookiesSetting` = 2 | Works, but not without a connection |
| `URLBlocklist` = `*`, with this site in `URLAllowlist` | Works |

Web Files respects these choices on purpose and doesn't work around them.

Tested in December 2026 in Chromium 159 on Linux with the real policies, not in Edge or on Windows. The names were compared with [Microsoft's list for Edge](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies) on 23 December 2026. For Chrome, see [Google's list](https://chromeenterprise.google/policies/).

## Development

Needs Node.js 22 from 22.22.2, 24 from 24.15, or 26 and newer.

```sh
npm install
npm run dev        # start the development server
npm run test:unit  # run the tests
npm run lint       # look for common mistakes in the code
npm run build      # check types and build the site into dist/
```

Safari on a Mac, a kiosk in Edge and Chrome, and the screen reader NVDA have checks of their own in `e2e/real`. They run on GitHub: choose "Real browsers" under Actions and then "Run workflow".

Every push to `main` is tested and published to GitHub Pages. The contents of `dist/` also work on any other static web host. The build adds a content security policy that blocks the page from sending requests.

### Give the site its own address

Put the site on its own domain or subdomain, such as `files.example.com`, and not in a folder next to other sites. A browser shares its storage between everything on one address. Every other page there could read which folders people added, and use the access they gave.

Two copies of this site in different folders of one address also share the list of added folders. Each keeps its own files for working offline.

## License

[MIT](LICENSE)

Support for `.7z`, `.rar` and the other archives besides zip comes from [7-Zip](https://www.7-zip.org) 26.06, built from its official source in `vendor/7-zip`. It has its own license: GNU LGPL with the unRAR restriction. That code may not be used to develop a RAR (WinRAR) compatible archiver. A workflow warns when there is a newer version.

Support for `.tif` scans comes from [utif2](https://www.npmjs.com/package/utif2) (MIT).

Support for `.heic` photos comes from [libheif-js](https://www.npmjs.com/package/libheif-js) (GNU LGPL 3), a build of libheif and libde265. It is only downloaded when someone opens such a photo.

PDFs are edited with [pdf-lib](https://www.npmjs.com/package/pdf-lib). It can't add or remove passwords, so its fork [@cantoo/pdf-lib](https://www.npmjs.com/package/@cantoo/pdf-lib) does only that.

The build makes `licenses.txt` with the notices of all software in the site, and the site links to it. Keep that file when you host a copy of `dist/`. Texts that no package has are in `licenses/`.
