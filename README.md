# Web Files

[![Deploy to GitHub Pages](https://github.com/KobeBrandt/web-files/actions/workflows/deploy.yml/badge.svg)](https://github.com/KobeBrandt/web-files/actions/workflows/deploy.yml)
[![Website](https://img.shields.io/website?url=https%3A%2F%2Ffiles.kbrandt.dev&label=files.kbrandt.dev)](https://files.kbrandt.dev/)
[![License: MIT](https://img.shields.io/github/license/KobeBrandt/web-files)](LICENSE)
[![Vue 3](https://img.shields.io/badge/Vue-3-4FC08D?logo=vuedotjs&logoColor=white)](https://vuejs.org/)
[![TypeScript 6](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

Check, edit and organize files and zips in the browser, for PCs where the file explorer isn't available. It is a static Vue site: files are handled in the browser and never sent to a server. See [what that covers](https://github.com/KobeBrandt/web-files/wiki/Privacy).

**Use it at https://files.kbrandt.dev/**

## What it does

- **Open** copies of files and zips, look through a folder such as Downloads, or work on the real files in a folder or on a USB drive.
- **Organize:** search, rename, move, delete with undo, find duplicates and see what fills a drive.
- **Archives:** edit zips like folders, also with a password or in parts. Open `.7z`, `.rar`, `.tar`, `.iso` and more.
- **View and edit** pictures, text and CSV files. Preview Office files, emails, `.heic` photos and `.tif` scans.
- **PDFs:** combine, reorder, sign, fill in, black out, shrink and protect.
- **Check downloads** for suspicious files and with checksums. This is a quick check of names and file types, **not a virus scanner**.

The site also works offline after the first visit, and is available in English, Dutch, French and German.

## Documentation

Everything is explained in the [wiki](https://github.com/KobeBrandt/web-files/wiki):

- [Getting started](https://github.com/KobeBrandt/web-files/wiki/Getting-Started), [FAQ](https://github.com/KobeBrandt/web-files/wiki/FAQ) and [troubleshooting](https://github.com/KobeBrandt/web-files/wiki/Troubleshooting)
- [Keyboard shortcuts](https://github.com/KobeBrandt/web-files/wiki/Keyboard-Shortcuts) and [limits](https://github.com/KobeBrandt/web-files/wiki/Limits)
- [Privacy](https://github.com/KobeBrandt/web-files/wiki/Privacy), and [backups and Clear everything](https://github.com/KobeBrandt/web-files/wiki/Backups-and-Clear-Everything)
- [Shared and managed PCs](https://github.com/KobeBrandt/web-files/wiki/Shared-and-Managed-PCs), with the browser policies for administrators
- [Architecture](https://github.com/KobeBrandt/web-files/wiki/Architecture), [testing](https://github.com/KobeBrandt/web-files/wiki/Testing), and [hosting your own copy](https://github.com/KobeBrandt/web-files/wiki/Deployment-and-Self-Hosting)

**On a shared PC, use a private window, or let the browser clear site data when it closes.**

## Browsers

| | Edge and Chrome | Firefox | Safari |
|---|---|---|---|
| The site | 111 | 115 | 16.4 |
| Edit pages, and add text or a signature to a PDF | 147 | 144 | 26.2 |
| Add folder | yes, on Android from 132 | no | no |
| Save an edited WebP image | yes | yes | no |
| View folder on a phone or tablet | 132 | 142 | 18.4 |

A number is the lowest version that has what the site uses, from MDN's browser data. Not every version was tried.

## Development

Needs Node.js 22 from 22.22.2, 24 from 24.15, or 26 and newer.

```sh
npm install
npm run dev        # start the development server
npm run test:unit  # run the tests
npm run lint       # look for common mistakes in the code
npm run build      # check types and build the site into dist/
```

See [CONTRIBUTING](CONTRIBUTING.md) before you open a pull request. Every push to `main` is tested and published to GitHub Pages.

## License

[MIT](LICENSE)

Support for `.7z`, `.rar` and the other archives besides zip comes from [7-Zip](https://www.7-zip.org) 26.06, built from its official source in `vendor/7-zip`. It has its own license: GNU LGPL with the unRAR restriction. That code may not be used to develop a RAR (WinRAR) compatible archiver. A workflow warns when there is a newer version.

Support for `.tif` scans comes from [utif2](https://www.npmjs.com/package/utif2) (MIT).

Support for `.heic` photos comes from [libheif-js](https://www.npmjs.com/package/libheif-js) (GNU LGPL 3), a build of libheif and libde265. It is only downloaded when someone opens such a photo.

PDFs are edited with [pdf-lib](https://www.npmjs.com/package/pdf-lib). It can't add or remove passwords, so its fork [@cantoo/pdf-lib](https://www.npmjs.com/package/@cantoo/pdf-lib) does only that.

The build makes `licenses.txt` with the notices of all software in the site, and the site links to it. Keep that file when you host a copy of `dist/`. Texts that no package has are in `licenses/`.
