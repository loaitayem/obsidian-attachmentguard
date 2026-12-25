# AttachmentGuard

Find the media your notes no longer use, the embeds that no longer work, and the files you stored twice, then clean them up without risking a single byte. AttachmentGuard works offline, never deletes anything, and every change can be undone.

Sync storage is capped (1 GB on the standard plan) and screenshots, pasted images and PDFs pile up as notes are edited, moved and deleted. A one-time cleanup often frees more than a year of a bigger storage plan costs.

## Free

Everything that reads your vault is free, with no account and no network access.

- **Orphan attachments:** images, audio, video, PDFs, spreadsheets and archives that no note, canvas or property links to.
- **Broken embeds and links:** every link to a missing media file, with the exact note and line, plus a suggestion when a file with the same name exists elsewhere.
- **Exact duplicates:** files grouped by a real SHA-256 content hash, never by name or size alone.
- **Oversized files:** anything above a threshold you choose (2 MB by default), with the total space you could reclaim and what share of your sync storage cap that is.
- **Copy audit summary** and **Restore quarantined files** are always free, so you are never locked out of an undo.

Links are read the way Obsidian reads them: wikilinks and embeds (`![[pic.png|300]]`, `![[file.pdf#page=2|Alias]]`), Markdown links and images (including `<paths with spaces>` and `%20`), HTML `src` attributes, reference-style definitions, canvas files and link-bearing properties such as `banner`, `cover` and `image`. Code blocks, inline code and external URLs are ignored. When a name matches several files, every match counts as used, so nothing is called an orphan by mistake.

## Pro: $19 once

Pro adds the actions. Nothing happens until you review a preview and confirm.

- **Orphan quarantine:** moves unused files into `.attachmentguard-quarantine/<timestamp>/` with an `undo-manifest.json`. Files are moved, never deleted.
- **Duplicate cleanup:** keeps one copy (the shortest path, or the one you pick), re-points every link in your notes to it, then quarantines the extra copies. Aliases, sub-paths, titles, line endings, frontmatter and code blocks are left exactly as written. A copy that cannot be re-pointed with certainty is kept.
- **Broken embed fixes:** re-points a missing link at a file with the same name, only when exactly one such file exists.
- **Report export:** Markdown, CSV and JSON. The CSV is safe to open in a spreadsheet and the Markdown report cannot create links or HTML.

Notes are edited through Obsidian's atomic `process` call, so anything you type while a plan is open is never overwritten. Restore puts back moved files and, for notes, only undoes a change if the note still matches what AttachmentGuard wrote.

## Privacy and network use

- No telemetry, no analytics, no ads, and nothing leaves your vault.
- The only network request is the license check to `https://api.polar.sh/v1/customer-portal/license-keys/validate`. It sends your license key and the seller's organization ID, and only when you press **Activate** or **Re-verify**, or once when Obsidian starts if your offline period has less than 5 days left.
- After a successful check Pro works offline for 30 days. The stored record is sealed with an HMAC so edits are detected (tamper-evident, not tamper-proof).
- Buying Pro creates a checkout and customer record with Polar.sh, which collects your email. Pro is optional; the free features stay free.

## Install

Copy `main.js`, `manifest.json` and `styles.css` into `<your vault>/.obsidian/plugins/attachmentguard-vault-cleaner/` and enable the plugin, or install it from the community plugin browser once listed. Works on desktop and mobile.

## Build and test

There are no dependencies to install.

```sh
npm run build   # deterministic: identical bytes every run
npm test
```

## License

Free to use, not to resell. See `LICENSE`. Built with AI assistance; tested offline in Node (137 automated tests).

© 2026 FABROQ LLC. Terms of use: see [LICENSE](LICENSE).
