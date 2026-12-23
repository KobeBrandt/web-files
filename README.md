# Web Files

[![Deploy to GitHub Pages](https://github.com/KobeBrandt/web-files/actions/workflows/deploy.yml/badge.svg)](https://github.com/KobeBrandt/web-files/actions/workflows/deploy.yml)
[![Website](https://img.shields.io/website?url=https%3A%2F%2Ffiles.kbrandt.dev&label=files.kbrandt.dev)](https://files.kbrandt.dev/)
[![License: MIT](https://img.shields.io/github/license/KobeBrandt/web-files)](LICENSE)
[![Vue 3](https://img.shields.io/badge/Vue-3-4FC08D?logo=vuedotjs&logoColor=white)](https://vuejs.org/)
[![TypeScript 6](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

Check, edit and organize files and zips in the browser, for PCs where the file explorer isn't available. It is a static Vue site: files are handled in the browser and never sent to a server.

**Use it at https://files.kbrandt.dev/**

## What it does

### Open and organize

- **Open files:** view or edit copies of files and zips, then download the result. The originals don't change.
- **Check Downloads:** look through your Downloads folder as a working copy. Editing or deleting here doesn't change the originals.
- **Add folder:** work on the real files in a folder or on a USB drive. Edits, moves and deletions happen on the PC itself. The browser remembers added folders.
- **Drop files and folders** on the page to open them, or to add them to the folder you're in.
- **Search** in the current folder, or also in its subfolders and zips.
- **Thumbnails:** switch between a list and a grid with small previews of your images.
- **Undo delete:** deleted files can be put back.

### Zips and other archives

- **Zips** open like folders. Add, rename, move, delete and edit what's inside, then save or extract. Password-protected zips work and keep their password.
- **Create a zip** from any selection.
- **Other archives:** `.7z`, `.rar`, `.tar`, `.gz`, `.bz2` and `.xz`, including `.tar.gz`. Edits are saved as a new zip. The limit is 500 MB of unpacked files.

### View and edit

- **Preview** images, video, audio, PDF and text.
- **Word and Excel:** a simple, view-only preview of `.docx` and `.xlsx` files.
- **Text:** edit files saved as UTF-8, up to 512 KB, with find and replace.
- **Images:** rotate, crop and resize JPG, PNG and WebP.

### Edit PDFs

- **Combine** PDFs, JPGs and PNGs into one PDF, in the order you choose. You can also turn a single image into a PDF.
- **Edit pages:** rotate, delete and reorder pages.
- **Save pages as a new PDF**, such as `1-3, 5`.
- **Add text or a drawn signature** to a page. The signature is a drawing, not a certified digital signature.

### Check downloads

- **Suspicious files:** warns about programs, scripts and files that pretend to be something else, such as `invoice.pdf.exe`. This is a quick check of names and file types, **not a virus scanner**.
- **Checksums:** compare a file with the MD5, SHA-1, SHA-256 or SHA-512 checksum from a website.

The site also works offline after the first visit, and is available in English, Dutch, French and German. The texts are in `src/i18n`.

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Arrow keys, Home, End | Move through the files |
| Enter | Open |
| Shift + arrow keys | Select more files |
| Ctrl + A | Select everything |
| Esc | Clear the selection |
| F2 | Rename |
| Delete | Delete, with undo |
| Shift + Delete | Delete permanently from an added folder |
| Backspace | Go up one folder |
| Ctrl + F | Find and replace, in the text editor |
| Ctrl + S | Save, in the text editor |

## Good to know

- **Add folder** needs Edge or Chrome, and an `https` address or `localhost`.
- Browsers don't let a site change the Downloads folder itself. Subfolders and most other folders are fine.
- Files you delete from an added folder move to `Web Files - Deleted` at the top of that folder. They take up space until you delete them there. When you select everything and delete it, that folder stays.
- Deleting in `Web Files - Deleted`, or with Shift + Delete, is permanent and skips the recycle bin.
- The browser hides some files from sites, such as `.dll`, `.ini` and `.lnk`, and symbolic links. It also hides files and folders with a name that starts or ends with a space, starts with `~`, or has an invisible character. Those are joined emoji (such as a family), the half-space of Persian, soft hyphens, marks for the writing direction and control characters. All of these are missing from copies, zips and lists. When you move, rename or delete a folder that has them, they stay where they are and you get a message.
- Browsers don't let a site make a `.git` folder. A project folder that has one can't be moved, renamed or put in `Web Files - Deleted`, and a copy of it misses that part.
- PDFs with a password can't be edited or combined. Editing a PDF with a digital signature makes that signature invalid.
- Combined PDFs and pages saved as a new PDF lose their bookmarks, and forms may no longer be fillable.
- Text added to a PDF can only use Western European characters.
- Page thumbnails of a PDF can miss some fonts or images. The saved PDF still has them.
- When a USB stick is pulled out during a copy, empty files can stay behind. The app names them when you open that folder again, and offers to remove them.
- A working copy still reads the originals. Leave them in place while the tab is open. Files that are deleted or changed in the meantime can no longer be read. Firefox doesn't notice a change, and uses the new contents.
- Renaming, moving, deleting and restoring in an added folder keeps the date of a file, when the browser can move it. Copies and saved files get the current date. That also goes for programs and scripts, files that go to another disk, and browsers that can't move files.
- A file from a zip can have a name that the browser refuses in an added folder, or one that is too long. It then gets a similar or shorter name, and the app says so. The zip keeps the original name.
- Copying never replaces a file. A duplicate gets a number, like `photo (2).jpg`.

### Full access to downloads on a managed PC

Let Edge save downloads in a folder that sites may open, then add that folder in Web Files. Use the [DownloadDirectory](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies/downloaddirectory) policy, for example with `C:\KioskDownloads`.

## Development

Needs Node.js 22.18 or newer.

```sh
npm install
npm run dev        # start the development server
npm run test:unit  # run the tests
npm run build      # check types and build the site into dist/
```

Every push to `main` is tested and published to GitHub Pages. The contents of `dist/` also work on any other static web host. The build adds a content security policy that blocks the page from sending requests.

## License

[MIT](LICENSE)

Support for `.7z`, `.rar` and the other archives besides zip comes from [7z-wasm](https://www.npmjs.com/package/7z-wasm), a build of 7-Zip with its own license: GNU LGPL with the unRAR restriction. That code may not be used to develop a RAR (WinRAR) compatible archiver.
