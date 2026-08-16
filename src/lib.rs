//! Utility Gain — a starter nih-plug plugin, now with a webview (React/Vite) UI.
//!
//! Architecture, top to bottom:
//!
//!   * `process()` runs on the real-time **audio thread**. It reads parameters,
//!     does the DSP, and writes peak-meter values into lock-free atomics. It
//!     never allocates, never locks, never touches the webview directly.
//!
//!   * The **editor / GUI thread** hosts a `wry` WebView that renders the React
//!     app. A small event-loop closure (see `editor()`) runs every GUI frame and
//!     is the *only* place that talks to the webview:
//!       - it drains JSON messages coming *from* JS (`ctx.next_event()`) and
//!         turns them into parameter changes via the `ParamSetter`, and
//!       - it pushes JSON messages *to* JS (`ctx.send_json(...)`): parameter
//!         snapshots (so host automation / preset recall update the UI) and the
//!         meter levels the audio thread just measured.
//!
//! The two threads communicate only through `Arc`-shared atomics — never by
//! calling across the thread boundary — which is what keeps the audio thread
//! real-time-safe.
//!
//! Signal chain, in order: mute -> gain -> pan -> mono -> phase invert -> DC filter.

use nih_plug::prelude::*;
use nih_plug_webview::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;

// ─── Meter transport (audio thread → GUI thread) ─────────────────────────────

/// Per-channel peak levels, written by the audio thread and read by the GUI
/// thread. Stored as `AtomicU32` holding the bit pattern of an `f32` so the
/// audio thread can publish a value with a single non-blocking store — no lock,
/// no allocation.
#[derive(Default)]
struct PeakMeters {
    in_l: AtomicU32,
    in_r: AtomicU32,
    out_l: AtomicU32,
    out_r: AtomicU32,
}

#[inline]
fn store_f32(slot: &AtomicU32, v: f32) {
    slot.store(v.to_bits(), Ordering::Relaxed);
}

#[inline]
fn load_f32(slot: &AtomicU32) -> f32 {
    f32::from_bits(slot.load(Ordering::Relaxed))
}

// ─── Parameters ──────────────────────────────────────────────────────────────

/// The plugin's parameters. Everything the user can turn/click lives here so the
/// DAW can see, save, and automate it.
#[derive(Params)]
struct UtilityGainParams {
    /// Output gain in decibels. `smoothed` prevents clicks when the knob moves.
    #[id = "gain"]
    pub gain: FloatParam,

    /// Stereo pan: -1.0 = hard left, 0.0 = center, +1.0 = hard right.
    #[id = "pan"]
    pub pan: FloatParam,

    /// Collapse stereo to mono (L+R summed, halved).
    #[id = "mono"]
    pub mono: BoolParam,

    /// Invert polarity (multiply both channels by -1).
    #[id = "phase"]
    pub phase: BoolParam,

    /// Remove DC offset with a simple one-pole high-pass.
    #[id = "dc_filter"]
    pub dc_filter: BoolParam,

    /// Silence the output.
    #[id = "mute"]
    pub mute: BoolParam,

    /// Not a parameter — a shared flag the GUI thread polls. Every parameter's
    /// value-change callback flips this to `true`; the editor event loop notices,
    /// pushes a fresh snapshot to the webview, and resets it. This is how host
    /// automation and preset recall get reflected back into the React UI.
    ///
    /// The `#[derive(Params)]` macro ignores fields with no `#[id]`/`#[persist]`/
    /// `#[nested]` attribute, so this is just carried along as plain state.
    params_changed: Arc<AtomicBool>,
}

impl UtilityGainParams {
    fn new() -> Self {
        let params_changed = Arc::new(AtomicBool::new(false));

        // One callback, shared by every parameter: "something changed, GUI should
        // re-read". `Ordering::Relaxed` is fine — we only need eventual visibility
        // of a boolean, and the GUI polls it every frame.
        let flag = params_changed.clone();
        let notify = Arc::new(move |_: f32| flag.store(true, Ordering::Relaxed));
        let flag_b = params_changed.clone();
        let notify_bool = Arc::new(move |_: bool| flag_b.store(true, Ordering::Relaxed));

        Self {
            // FINAL GAIN RANGE: -60 dB .. +24 dB (default 0 dB). We adopt the
            // Rust/DSP range as authoritative and widen the UI to match, so every
            // point the host can automate is reachable from the knob.
            gain: FloatParam::new("Gain", 0.0, FloatRange::Linear { min: -60.0, max: 24.0 })
                .with_smoother(SmoothingStyle::Linear(20.0))
                .with_unit(" dB")
                .with_step_size(0.1)
                .with_callback(notify.clone()),

            // FINAL PAN RANGE: -1.0 .. +1.0 (default 0.0, center). The UI keeps its
            // -100..+100 display but converts to this on the wire.
            pan: FloatParam::new("Pan", 0.0, FloatRange::Linear { min: -1.0, max: 1.0 })
                .with_smoother(SmoothingStyle::Linear(20.0))
                .with_callback(notify.clone()),

            mono: BoolParam::new("Mono", false).with_callback(notify_bool.clone()),
            phase: BoolParam::new("Phase Invert", false).with_callback(notify_bool.clone()),
            dc_filter: BoolParam::new("DC Filter", false).with_callback(notify_bool.clone()),
            mute: BoolParam::new("Mute", false).with_callback(notify_bool.clone()),

            params_changed,
        }
    }

    /// A full snapshot of every parameter's current value, in the units the
    /// webview expects (gain in dB, pan in -1..1, bools as JSON booleans).
    fn snapshot(&self) -> Value {
        json!({
            "gain": self.gain.value(),
            "pan": self.pan.value(),
            "mono": self.mono.value(),
            "phase": self.phase.value(),
            "dc_filter": self.dc_filter.value(),
            "mute": self.mute.value(),
        })
    }
}

impl Default for UtilityGainParams {
    fn default() -> Self {
        Self::new()
    }
}

// ─── Messages from the webview (JS → Rust) ───────────────────────────────────

/// Everything the React UI can send us. `serde` tags on `"type"`, matching the
/// `{ type: "...", ... }` objects `sendToPlugin(...)` posts from JS.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Action {
    /// Sent once when the page loads: "tell me the window size and current
    /// parameter values so I can render the correct state."
    Init,
    /// User grabbed a control — begin a host automation gesture.
    Begin { id: String },
    /// User is dragging/clicking — set the parameter's plain value.
    Set { id: String, value: f64 },
    /// User let go — end the automation gesture.
    End { id: String },
}

// ─── Plugin ──────────────────────────────────────────────────────────────────

struct UtilityGain {
    params: Arc<UtilityGainParams>,
    /// Shared with the editor closure; written on the audio thread each block.
    peak_meters: Arc<PeakMeters>,
    /// One-pole high-pass state, per channel, for the DC filter.
    dc_x1: [f32; 2],
    dc_y1: [f32; 2],
}

impl Default for UtilityGain {
    fn default() -> Self {
        Self {
            params: Arc::new(UtilityGainParams::default()),
            peak_meters: Arc::new(PeakMeters::default()),
            dc_x1: [0.0; 2],
            dc_y1: [0.0; 2],
        }
    }
}

impl Plugin for UtilityGain {
    const NAME: &'static str = "Utility Gain";
    const VENDOR: &'static str = "Terra Echo Studios";
    const URL: &'static str = "https://terraechostudio.com";
    const EMAIL: &'static str = "terraechostudios@gmail.com";
    const VERSION: &'static str = env!("CARGO_PKG_VERSION");

    // Stereo in, stereo out.
    const AUDIO_IO_LAYOUTS: &'static [AudioIOLayout] = &[AudioIOLayout {
        main_input_channels: NonZeroU32::new(2),
        main_output_channels: NonZeroU32::new(2),
        ..AudioIOLayout::const_default()
    }];

    const SAMPLE_ACCURATE_AUTOMATION: bool = true;

    type SysExMessage = ();
    type BackgroundTask = ();

    fn params(&self) -> Arc<dyn Params> {
        self.params.clone()
    }

    /// Build the webview editor. Runs on the GUI thread when the host opens the
    /// plugin window.
    fn editor(&mut self, _async_executor: AsyncExecutor<Self>) -> Option<Box<dyn Editor>> {
        // Clones of the shared state the event-loop closure needs. These are
        // `Arc`s, so both the audio thread and the GUI thread see the same data.
        let params = self.params.clone();
        let peak_meters = self.peak_meters.clone();
        let params_changed = self.params.params_changed.clone();

        // We serve the UI over a custom URL scheme (`nih://localhost/…`) rather
        // than as a raw HTML string. Loading a string uses WKWebView's
        // `loadHTMLString`, which gives the page a *null origin* — and WKWebView
        // refuses to execute `<script type="module">` under a null origin, so a
        // Vite/React bundle silently never boots (you get a blank/black window).
        // A custom scheme gives the page a real origin, so ES modules run.
        let editor = WebViewEditor::new(
            HTMLSource::URL("nih://localhost/index.html"),
            (WINDOW_WIDTH, WINDOW_HEIGHT),
        )
            // Serve the embedded, fully-inlined React app for any request on the
            // `nih` scheme. `UI_HTML` is baked into the binary at compile time
            // (see the const below), so there are no external files at runtime.
            .with_custom_protocol("nih".to_owned(), |_req| {
                Ok(nih_plug_webview::http::Response::builder()
                    .header("Content-Type", "text/html")
                    .body(std::borrow::Cow::Borrowed(UI_HTML.as_bytes()))
                    .expect("failed to build webview HTTP response"))
            })
            // Matches the React panel's gradient so there's no flash/border.
            .with_background_color((34, 34, 40, 255))
            .with_developer_mode(true)
            .with_event_loop(move |ctx, setter, _window| {
                // 1) Drain everything the UI has sent us since the last frame.
                while let Ok(value) = ctx.next_event() {
                    if let Ok(action) = serde_json::from_value::<Action>(value) {
                        handle_action(action, &params, &setter, ctx);
                    }
                }

                // 2) If any parameter changed (from the host, a preset, or even our
                //    own setter above), push a fresh snapshot so the UI re-syncs.
                if params_changed.swap(false, Ordering::Relaxed) {
                    let mut msg = params.snapshot();
                    msg["type"] = json!("param_change");
                    ctx.send_json(msg);
                }

                // 3) Push the latest meter levels every frame. Cheap: four floats.
                ctx.send_json(json!({
                    "type": "meter",
                    "inL": load_f32(&peak_meters.in_l),
                    "inR": load_f32(&peak_meters.in_r),
                    "outL": load_f32(&peak_meters.out_l),
                    "outR": load_f32(&peak_meters.out_r),
                }));
            });

        Some(Box::new(editor))
    }

    /// The audio callback. Runs on the real-time thread — no allocation, no locking.
    fn process(
        &mut self,
        buffer: &mut Buffer,
        _aux: &mut AuxiliaryBuffers,
        _context: &mut impl ProcessContext<Self>,
    ) -> ProcessStatus {
        let sample_rate = _context.transport().sample_rate;

        // DC-blocker coefficient (~20 Hz corner). Higher = lower corner frequency.
        let dc_r = 1.0 - (2.0 * std::f32::consts::PI * 20.0 / sample_rate);

        // Block-level peak accumulators (plain stack floats — no allocation). We
        // take the max over the whole block and publish once at the end, rather
        // than storing to the atomics every sample.
        let mut peak_in_l = 0.0f32;
        let mut peak_in_r = 0.0f32;
        let mut peak_out_l = 0.0f32;
        let mut peak_out_r = 0.0f32;

        for mut channel_samples in buffer.iter_samples() {
            // Read parameter values once per sample frame.
            let mute = self.params.mute.value();
            let gain_db = self.params.gain.smoothed.next();
            let gain = util::db_to_gain(gain_db);
            let pan = self.params.pan.smoothed.next();
            let mono = self.params.mono.value();
            let phase = self.params.phase.value();
            let dc = self.params.dc_filter.value();

            // Capture the *input* peak from the raw samples, before any processing
            // (and regardless of mute — the input meter shows what's coming in).
            let in_l = *channel_samples.get_mut(0).unwrap();
            let in_r = *channel_samples.get_mut(1).unwrap();
            peak_in_l = peak_in_l.max(in_l.abs());
            peak_in_r = peak_in_r.max(in_r.abs());

            if mute {
                for sample in channel_samples.iter_mut() {
                    *sample = 0.0;
                }
                // Output is silence this frame — contributes 0 to the output peak.
                continue;
            }

            // 1. Mono: sum and halve.
            let (mut l, mut r) = if mono {
                let m = (in_l + in_r) * 0.5;
                (m, m)
            } else {
                (in_l, in_r)
            };

            // 2. Gain.
            l *= gain;
            r *= gain;

            // 3. Pan (equal-power-ish; simple linear here for clarity).
            //    pan -1 => full left, +1 => full right.
            let left_gain = (1.0 - pan).min(1.0);
            let right_gain = (1.0 + pan).min(1.0);
            l *= left_gain;
            r *= right_gain;

            // 4. Phase invert.
            if phase {
                l = -l;
                r = -r;
            }

            // 5. DC filter (one-pole high-pass per channel): y = x - x1 + R*y1
            if dc {
                let out_l = l - self.dc_x1[0] + dc_r * self.dc_y1[0];
                self.dc_x1[0] = l;
                self.dc_y1[0] = out_l;
                l = out_l;

                let out_r = r - self.dc_x1[1] + dc_r * self.dc_y1[1];
                self.dc_x1[1] = r;
                self.dc_y1[1] = out_r;
                r = out_r;
            }

            // Capture the *output* peak from the finished samples.
            peak_out_l = peak_out_l.max(l.abs());
            peak_out_r = peak_out_r.max(r.abs());

            *channel_samples.get_mut(0).unwrap() = l;
            *channel_samples.get_mut(1).unwrap() = r;
        }

        // Publish this block's peaks for the GUI thread. Four non-blocking stores.
        store_f32(&self.peak_meters.in_l, peak_in_l);
        store_f32(&self.peak_meters.in_r, peak_in_r);
        store_f32(&self.peak_meters.out_l, peak_out_l);
        store_f32(&self.peak_meters.out_r, peak_out_r);

        ProcessStatus::Normal
    }
}

/// Apply one message from the UI. Split out of the closure for readability.
/// `Begin`/`End` bracket a host automation gesture; `Set` writes the value.
fn handle_action(
    action: Action,
    params: &Arc<UtilityGainParams>,
    setter: &ParamSetter,
    ctx: &nih_plug_webview::WindowHandler,
) {
    match action {
        Action::Init => {
            // Reply with the window size and a full parameter snapshot so the UI
            // renders the correct initial state.
            let mut msg = params.snapshot();
            msg["type"] = json!("init_state");
            msg["width"] = json!(WINDOW_WIDTH);
            msg["height"] = json!(WINDOW_HEIGHT);
            ctx.send_json(msg);
        }
        Action::Begin { id } => match id.as_str() {
            "gain" => setter.begin_set_parameter(&params.gain),
            "pan" => setter.begin_set_parameter(&params.pan),
            "mono" => setter.begin_set_parameter(&params.mono),
            "phase" => setter.begin_set_parameter(&params.phase),
            "dc_filter" => setter.begin_set_parameter(&params.dc_filter),
            "mute" => setter.begin_set_parameter(&params.mute),
            _ => {}
        },
        Action::End { id } => match id.as_str() {
            "gain" => setter.end_set_parameter(&params.gain),
            "pan" => setter.end_set_parameter(&params.pan),
            "mono" => setter.end_set_parameter(&params.mono),
            "phase" => setter.end_set_parameter(&params.phase),
            "dc_filter" => setter.end_set_parameter(&params.dc_filter),
            "mute" => setter.end_set_parameter(&params.mute),
            _ => {}
        },
        Action::Set { id, value } => match id.as_str() {
            // Floats carry their plain value (gain in dB, pan in -1..1).
            "gain" => setter.set_parameter(&params.gain, value as f32),
            "pan" => setter.set_parameter(&params.pan, value as f32),
            // Bools arrive as 0/1.
            "mono" => setter.set_parameter(&params.mono, value != 0.0),
            "phase" => setter.set_parameter(&params.phase, value != 0.0),
            "dc_filter" => setter.set_parameter(&params.dc_filter, value != 0.0),
            "mute" => setter.set_parameter(&params.mute, value != 0.0),
            _ => {}
        },
    }
}

/// Window size, in logical pixels. The React panel now fills the window edge to
/// edge (no margin/border), so the window matches the panel's rendered size.
const WINDOW_WIDTH: u32 = 560;
const WINDOW_HEIGHT: u32 = 429;

/// The React app, built by Vite into a single self-contained HTML file (all
/// JS/CSS inlined). `include_str!` bakes it into the plugin binary at compile
/// time and the custom protocol handler serves it to the webview.
///
/// NOTE: you must run the UI build (`npm run build` in "Utility Gain Plugin UI/")
/// before `cargo build`, or this file won't exist and compilation fails with a
/// clear "file not found" error.
const UI_HTML: &str = include_str!("../Utility Gain Plugin UI/dist/index.html");

// ---- VST3 + CLAP metadata ----

impl ClapPlugin for UtilityGain {
    const CLAP_ID: &'static str = "com.terraechostudio.utility-gain";
    const CLAP_DESCRIPTION: Option<&'static str> = Some("Utility gain, pan, mono, phase, DC filter");
    const CLAP_MANUAL_URL: Option<&'static str> = Some(Self::URL);
    const CLAP_SUPPORT_URL: Option<&'static str> = None;
    const CLAP_FEATURES: &'static [ClapFeature] =
        &[ClapFeature::AudioEffect, ClapFeature::Stereo, ClapFeature::Utility];
}

impl Vst3Plugin for UtilityGain {
    const VST3_CLASS_ID: [u8; 16] = *b"TerraEchoUtilGn1";
    const VST3_SUBCATEGORIES: &'static [Vst3SubCategory] =
        &[Vst3SubCategory::Fx, Vst3SubCategory::Tools];
}

nih_export_clap!(UtilityGain);
nih_export_vst3!(UtilityGain);
