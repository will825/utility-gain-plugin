//! Utility Gain — a starter nih-plug plugin.
//!
//! This is the DSP half of the plugin, with a default generic UI (nih-plug draws
//! sliders/buttons for every parameter automatically). Get this compiling and
//! making sound FIRST. Swap in your Figma-designed webview UI later.
//!
//! Signal chain, in order: mute -> gain -> pan -> mono -> phase invert -> DC filter.

use nih_plug::prelude::*;
use std::sync::Arc;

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
}

impl Default for UtilityGainParams {
    fn default() -> Self {
        Self {
            // -60..+24 dB, displayed and automated in dB, stored internally as gain.
            gain: FloatParam::new(
                "Gain",
                0.0,
                FloatRange::Linear { min: -60.0, max: 24.0 },
            )
            .with_smoother(SmoothingStyle::Linear(20.0))
            .with_unit(" dB")
            .with_step_size(0.1),

            pan: FloatParam::new("Pan", 0.0, FloatRange::Linear { min: -1.0, max: 1.0 })
                .with_smoother(SmoothingStyle::Linear(20.0)),

            mono: BoolParam::new("Mono", false),
            phase: BoolParam::new("Phase Invert", false),
            dc_filter: BoolParam::new("DC Filter", false),
            mute: BoolParam::new("Mute", false),
        }
    }
}

struct UtilityGain {
    params: Arc<UtilityGainParams>,
    /// One-pole high-pass state, per channel, for the DC filter.
    dc_x1: [f32; 2],
    dc_y1: [f32; 2],
}

impl Default for UtilityGain {
    fn default() -> Self {
        Self {
            params: Arc::new(UtilityGainParams::default()),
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

        for mut channel_samples in buffer.iter_samples() {
            // Read parameter values once per sample frame.
            let mute = self.params.mute.value();
            let gain_db = self.params.gain.smoothed.next();
            let gain = util::db_to_gain(gain_db);
            let pan = self.params.pan.smoothed.next();
            let mono = self.params.mono.value();
            let phase = self.params.phase.value();
            let dc = self.params.dc_filter.value();

            if mute {
                for sample in channel_samples.iter_mut() {
                    *sample = 0.0;
                }
                continue;
            }

            // Grab L/R (this starter assumes exactly 2 channels).
            let l = *channel_samples.get_mut(0).unwrap();
            let r = *channel_samples.get_mut(1).unwrap();

            // 1. Mono: sum and halve.
            let (mut l, mut r) = if mono {
                let m = (l + r) * 0.5;
                (m, m)
            } else {
                (l, r)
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

            *channel_samples.get_mut(0).unwrap() = l;
            *channel_samples.get_mut(1).unwrap() = r;
        }

        ProcessStatus::Normal
    }
}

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
