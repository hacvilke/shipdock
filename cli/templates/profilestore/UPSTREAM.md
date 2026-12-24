# Upstream provenance — ProfileStore (vendored)

This directory vendors the official **ProfileStore** module by MAD STUDIO
(by loleris), **unmodified**, so ShipDock projects can adopt session-locked
profile persistence without fetching dependencies at build time.

| Field | Value |
|---|---|
| Upstream repository | https://github.com/MadStudioRoblox/ProfileStore |
| Pinned commit | `45c9847cbcf1fc260369c50eb335aba7c35aecdd` (branch `main`, HEAD at fetch time) |
| Upstream tags | none exist — the commit hash above is the pin |
| Fetched | 2026-12-21 |
| Vendored file | `ProfileStore.luau` (upstream path: repository root) |
| File size | 64,654 bytes |
| SHA-256 | `ad43737203688b8e88cab34ebe8c483000c157e53bfb41e35f1b49ee89d0c95f` |
| License | Apache License 2.0 — see `LICENSE` in this directory (upstream copy) |
| API documentation | https://madstudioroblox.github.io/ProfileStore/api/ |

## Rules for this vendored copy

- **Do not edit `ProfileStore.luau`.** ShipDock-authored integration code
  lives in `ProfileService.luau` next to it. If you patch upstream, you can
  no longer diff against upstream — and security fixes stop being a
  one-file copy.
- To update: fetch the new upstream `ProfileStore.luau`, replace the file,
  re-check the SHA-256/size rows above, bump the pinned commit, and re-run
  `ProfileService.spec.luau` (see `README.md`) before shipping.
- The upstream project also ships `ProfileStoreTest.server.luau` (Studio
  test) — not vendored here; `ProfileService.spec.luau` is ShipDock's own
  lifecycle spec and exercises this exact file.
