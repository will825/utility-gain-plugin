# Utility Gain — Rust / nih-plug (VST3 + CLAP)

A utility audio plugin — **gain, pan, mono, phase invert, DC filter, mute** — built
in Rust with [nih-plug], with a React/Vite UI hosted in a webview. Produces a
**VST3** and a **CLAP** that load in Ableton, Bitwig, Reaper, etc.

![Utility Gain UI](docs/screenshot.png)

> Logic Pro only loads Audio Units, which nih-plug can't produce. A separate
> **C++/JUCE** port of this same plugin builds a native AU for Logic — see the
> `utility-gain-cpp` project.

## Layout

```
src/lib.rs                 the whole plugin: params, DSP process(), webview editor
Utility Gain Plugin UI/    the React/Vite UI (embedded into the binary at build)
vendor/nih-plug-webview/   pinned webview-editor crate (see notes below)
xtask/                     the bundler that produces the .vst3 / .clap
```

## Prerequisites

- Rust — https://rustup.rs
- Node.js (to build the UI)
- macOS command-line tools

## Build

The UI is embedded into the binary via `include_str!`, so **build the UI first**:

```bash
cd "Utility Gain Plugin UI" && npm install && npm run build && cd ..
cargo xtask bundle utility_gain --release
```

Bundles land in `target/bundled/` (`Utility Gain.vst3`, `Utility Gain.clap`).

## Install (macOS)

This project lives on an iCloud-synced Desktop, which (a) stamps builds with
`com.apple.quarantine` and (b) can leave duplicate binaries inside the bundle that
break its code signature — both cause the host to silently reject the plugin. This
one-liner builds, de-duplicates, re-signs, installs, and de-quarantines:

```bash
cargo xtask bundle utility_gain --release \
 && SRC="target/bundled/utility_gain.vst3" \
 && find "$SRC/Contents/MacOS" -name 'utility_gain [0-9]*' -delete \
 && codesign --force --deep --sign - "$SRC" \
 && rm -rf ~/Library/Audio/Plug-Ins/VST3/utility_gain.vst3 \
 && cp -R "$SRC" ~/Library/Audio/Plug-Ins/VST3/ \
 && find ~/Library/Audio/Plug-Ins/VST3/utility_gain.vst3/Contents/MacOS -name 'utility_gain [0-9]*' -delete \
 && xattr -dr com.apple.quarantine ~/Library/Audio/Plug-Ins/VST3/utility_gain.vst3 \
 && codesign -v ~/Library/Audio/Plug-Ins/VST3/utility_gain.vst3 && echo "installed"
```

Then in your DAW, rescan plugins. To load a **rebuilt** binary you must fully quit
and relaunch the DAW — hosts keep the old plugin code loaded for the session.

## Parameter ranges

- **Gain:** −60 … +24 dB (0 = unity)
- **Pan:** −1 … +1 in Rust; the UI shows −100 … +100 and converts

## Notes on the webview dependency

nih-plug has no built-in webview editor. `nih_plug_webview` (upstream) no longer
builds against current `baseview`, so we pin `nih_plug` to a compatible commit and
**vendor** a working fork of the webview crate under `vendor/`. The UI is served
over a custom `nih://` URL scheme (not a raw HTML string) so its ES-module bundle
runs — a null-origin page won't execute module scripts in WKWebView.

[nih-plug]: https://github.com/robbert-vdh/nih-plug
