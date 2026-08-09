# Utility Gain — starter plugin

A working audio plugin skeleton in Rust (nih-plug). It produces a VST3 and a CLAP
that load in any modern DAW. The DSP for gain, pan, mono, phase invert, DC filter,
and mute is already written. It ships with nih-plug's automatic generic UI so you
can hear it working before you build the pretty one.

## One-time setup

1. **Install Rust** (if you haven't): https://rustup.rs
2. On macOS you already have the Xcode command-line tools from building Fissure/Plumb.

## Build it

From this folder:

```bash
cargo xtask bundle utility_gain --release
```

The first build downloads nih-plug and compiles it — that takes a few minutes.
When it finishes, your plugins are in:

```
target/bundled/Utility Gain.vst3
target/bundled/Utility Gain.clap
```

## Install and test

Copy the bundle into your plugin folder, then rescan in your DAW:

- **VST3 (macOS):** `~/Library/Audio/Plug-Ins/VST3/`
- **CLAP (macOS):** `~/Library/Audio/Plug-Ins/CLAP/`

Then open Ableton / Logic / Reaper, drop **Utility Gain** on a track, and move the
gain slider. That's your plugin running. (Logic only loads AU, not VST3/CLAP — use
Reaper or Ableton to test, or add an AU target later.)

## What's here

- `src/lib.rs` — the whole plugin: parameters + the `process()` audio callback.
- `Cargo.toml` — dependencies and the plugin crate config.
- `xtask/` — the bundler that produces the .vst3/.clap files.

## Build order (do NOT skip ahead)

1. **Get this compiling and making sound.** Load it, confirm the gain knob changes level.
2. **Verify each control** one at a time: pan, mono, phase, DC filter, mute.
3. **Only then** replace the generic UI with your Figma design (webview approach —
   your Tauri/React skills apply directly). Sound first, polish second.

## Notes / rough edges to improve later

- Pan uses simple linear law; equal-power panning sounds better (see Claude Code prompt).
- The starter assumes exactly 2 channels. Mono/other layouts would need handling.
- No metering yet — the meters in your Figma design come after the DSP is solid.
