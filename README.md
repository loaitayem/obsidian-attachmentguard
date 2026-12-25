# AttachmentGuard playground

Browser demo for [AttachmentGuard](https://github.com/loaitayem/obsidian-attachmentguard), the Obsidian plugin that finds orphan attachments, broken embeds, case mismatches and exact duplicates. Intended GitHub Pages address: `https://loaitayem.github.io/obsidian-attachmentguard/` (not deployed yet).

Everything runs in the tab on a **simulated** vault you can edit. The page's Content-Security-Policy (`connect-src 'none'`) means it cannot make any network request, so there is nothing to upload and no analytics, fonts or CDNs. The "Try to send data out" button shows the browser refusing a request.

## What it does

- Three presets: Bloated Research Vault, Cross-Platform Sync Vault, Clean Vault. Edit the notes (`=== folder/note.md ===` headers) and the attachment list (`path | size | content-id`) and the audit re-runs at once.
- Findings table with type and text filters: orphans, broken embeds (with same-name suggestions), case mismatches (links that only work because macOS and Windows ignore case), duplicate copies by SHA-256 of identical content, oversized files, and reclaimable MB.
- Dry-run quarantine plan: which files would move into `.attachmentguard-quarantine/<timestamp>/`, the exact before/after of every rewritten link, what was kept for safety, and a check that the plan creates no new broken embed. Nothing is deleted or applied.
- Report download as JSON or as a Markdown table with escaped cells.
- Code blocks and inline code are ignored, so syntax examples never count as embeds.

The audit rules are the plugin's own code. `js/attachmentguard-engine.js` is generated from the plugin core by `scripts/bundle-engine.mjs` (comments and unused helpers removed); `js/vault-tools.js` adds the editable-vault parsing, the case-mismatch finder, the combined plan and the report writers.

## Free vs Pro

The plugin's free tier audits; Pro ($19, one-time) adds quarantine, duplicate cleanup, broken-embed fixes and report export. This page has no checkout link: it will be added to the plugin README when the listing is ready. It makes no claims about users, installs or reviews. Built with AI assistance and checked with automated tests.

## Run and test

No build step and no dependencies. Serve the folder with any static server (module scripts do not load from `file://`):

```sh
python3 -m http.server 8080   # then open http://127.0.0.1:8080/
node --test test/*.test.mjs   # Node 22 or newer
node scripts/verify-chrome.mjs  # needs Google Chrome; checks "/" and "/obsidian-attachmentguard/"
node scripts/hygiene.mjs      # prints HYGIENE_CLEAN
node scripts/bundle-engine.mjs --check   # needs the plugin core next to this folder
```

All asset paths are relative, so the site also works under a GitHub Pages project path. Free to use, not to resell: see `LICENSE`.
