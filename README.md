# Vault Steam Sync

BRAT-ready release package for the `vault-steam-sync` Obsidian plugin.

## Features

- Syncs Steam store metadata and SteamGridDB poster selections into game notes.
- Downloads and embeds Steam trailers.
- The BRAT export bundles the sync engine into a single installable `main.js`.

## BRAT Publishing

Use this folder as the root of a dedicated GitHub repository for this plugin.

Release assets should include:

- `manifest.json`
- `main.js`

The BRAT export bundles the runtime engine into `main.js`, so no extra runtime file is required in release assets.

`versions.json` should stay in the repository root for version mapping.
