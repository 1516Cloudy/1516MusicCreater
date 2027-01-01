use super::{
    Rng, Score,
    arrangement::{Arrangement, Note, PPQ},
};
use std::{f32::consts::TAU, sync::OnceLock};

pub(super) const RATE: usize = 24_000;
const HZ: f32 = RATE as f32;
type Frame = [f32; 2];

// Relative frequency, strength and decay time (seconds to 1/e amplitude).
// Inharmonic overtones make the plucked and struck voices distinct even on short notes.
type Partial = (f32, f32, f32);
fn partials(program: u8) -> &'static [Partial] {
    match program {
        4 => &[
            (1., 0.89, 1.3),
            (2., 0.19, 0.4),
            (3.004, 0.21, 0.36),
            (5.08, 0.14, 0.08),
            (7.1, 0.06, 0.05),
        ],
        10 => &[
            (1., 0.9, 0.58),
            (2.002, 0.25, 0.35),
            (2.76, 0.13, 0.12),
            (5.42, 0.11, 0.07),
            (8.93, 0.09, 0.04),
        ],
        24 | 25 => &[
            (1., 0.79, 0.55),
            (2., 0.42, 0.33),
            (3., 0.18, 0.31),
            (5., 0.15, 0.15),
            (6.02, 0.11, 0.08),
            (9.01, 0.1, 0.04),
        ],
        29 | 30 => &[
            (1., 0.73, 1.1),
            (1.003, 0.21, 0.76),
            (2., 0.33, 0.41),
            (3., 0.24, 0.67),
            (5., 0.17, 0.45),
            (7., 0.13, 0.27),
            (9., 0.09, 0.17),
        ],
        33 => &[
            (1., 1., 0.66),
            (2., 0.39, 0.42),
            (3., 0.17, 0.17),
            (4., 0.11, 0.09),
        ],
        38 => &[
            (1., 1., 1.4),
            (2., 0.41, 0.52),
            (3., 0.21, 0.37),
            (5., 0.12, 0.16),
        ],
        48 | 89 => &[
            (0.997, 0.54, 3.),
            (1.003, 0.51, 2.9),
            (2.005, 0.19, 2.),
            (3., 0.09, 2.1),
        ],
        81 => &[
            (0.997, 0.5, 1.2),
            (1.003, 0.55, 1.1),
            (2., 0.34, 0.29),
            (3., 0.25, 0.21),
            (4., 0.14, 0.14),
            (5., 0.1, 0.1),
        ],
        _ => &[
            (1., 0.69, 1.05),
            (1.0016, 0.22, 0.8),
            (2.001, 0.38, 0.47),
            (3.004, 0.19, 0.28),
            (4.01, 0.11, 0.18),
            (6.03, 0.08, 0.055),
        ],
    }
}

fn tone(samples: &mut [f32], note: Note, program: u8, hold: usize) {
    // 32-bit wrapping phase and a shared sine table keep exports light on small servers.
    static TABLE: OnceLock<Vec<f32>> = OnceLock::new();
    let wave = TABLE.get_or_init(|| {
        (0..16384)
            .map(|n| (n as f32 * TAU / 16384.).sin())
            .collect()
    });
    let hz = 440. * 2_f32.powf((note.pitch as f32 - 69.) / 12.);
    for &(ratio, mut amplitude, decay) in partials(program) {
        if hz * ratio >= HZ * 0.46 {
            continue;
        }
        let increment = (hz * ratio * 4_294_967_296. / HZ) as u32;
        let mut phase = 0_u32;
        let fall = (-1. / (HZ * decay)).exp();
        for sample in samples.iter_mut().take((decay * HZ * 10.) as usize) {
            *sample += wave[(phase >> 18) as usize] * amplitude;
            phase = phase.wrapping_add(increment);
            amplitude *= fall;
        }
    }
    let attack = match program {
        48 => 0.16,
        89 => 0.022,
        81 => 0.012,
        10 | 24 | 25 => 0.002,
        _ => 0.005,
    };
    let release = match program {
        48 | 10 => 0.18,
        33 | 38 => 0.016,
        81 | 89 | 29 | 30 => 0.036,
        _ => 0.08,
    };
    let rise = 1. / (HZ * attack);
    let fall = (-1. / (HZ * release)).exp();
    let mut gain = 0_f32;
    for (i, sample) in samples.iter_mut().enumerate() {
        gain = if i < hold {
            (gain + rise).min(1.)
        } else {
            gain * fall
        };
        *sample *= gain;
    }
}

fn percussion(samples: &mut [f32], key: u8, noise: &mut Rng) {
    let (hz, mut sweep, decay) = match key {
        36 => (49., 162., 0.091),
        38 => (172., 76., 0.064),
        46 => (0., 0., 0.083),
        _ => (0., 0., 0.019),
    };
    let mut envelope = 1.;
    let fall = (-1. / (HZ * decay)).exp();
    let slide = (-1. / (0.022 * HZ)).exp();
    let mut phase = 0_f32;
    let mut last = 0.;
    for sample in samples {
        let random = noise.next() as i32 as f32 / i32::MAX as f32;
        let bright = random - last;
        last = random;
        phase += (hz + sweep) * TAU / HZ;
        sweep *= slide;
        *sample = envelope
            * match key {
                36 => phase.sin() + random * sweep * 0.00041,
                38 => (phase.sin() * 0.44 + random * 0.64 + bright * 0.13) * 0.77,
                _ => bright * 0.37,
            };
        envelope *= fall;
    }
}

fn room(mix: &mut [Frame], beat: usize) {
    // Two short reflections and a quiet, tempo-synced, damped cross-channel echo.
    let mut echo = [0_f32; 2];
    let delay = beat * 3 / 4;
    for i in delay..mix.len() {
        for (ch, tap) in echo.iter_mut().enumerate() {
            *tap += 0.34 * (mix[i - delay][1 - ch] - *tap);
            mix[i][ch] += mix[i - 863][ch] * 0.085 + mix[i - 1283][1 - ch] * 0.063 + *tap * 0.122;
        }
    }
}

fn encode(mix: Vec<Frame>) -> Vec<u8> {
    let size = (mix.len() * 4) as u32;
    let mut bytes = Vec::with_capacity(44 + size as usize);
    bytes.extend(b"RIFF");
    bytes.extend((size + 36).to_le_bytes());
    bytes.extend(b"WAVEfmt \x10\0\0\0\x01\0\x02\0");
    bytes.extend((RATE as u32).to_le_bytes());
    bytes.extend((RATE as u32 * 4).to_le_bytes());
    bytes.extend(b"\x04\0\x10\0data");
    bytes.extend(size.to_le_bytes());
    let energy: f32 = mix.iter().flatten().map(|v| v * v).sum();
    let gain = (0.16 / (energy / (mix.len() * 2) as f32).sqrt()).min(8.);
    let end = mix.len() - 1;
    for (i, frame) in mix.into_iter().enumerate() {
        let fade = ((end - i) as f32 / (HZ * 0.38)).min(1.);
        for sample in frame {
            let v = sample * gain * fade;
            let limited = v / (1. + v * v).sqrt();
            bytes.extend(((limited * 32_000.) as i16).to_le_bytes());
        }
    }
    bytes
}

impl Arrangement {
    pub(super) fn frames(&self, ticks: u32) -> usize {
        (ticks as u64 * RATE as u64 * self.micros as u64 / (PPQ as u64 * 1_000_000)) as usize
    }
}

/// 24 kHz stereo 16-bit linear PCM. Invalid scores or durations return an empty byte vector.
pub fn wav(score: &Score, seconds: u32) -> Vec<u8> {
    if score.validate().is_err() || !(1..=60).contains(&seconds) {
        return vec![];
    }
    render(&score.arrange(seconds), seconds, &[], 1.)
}

pub(super) fn render(song: &Arrangement, seconds: u32, voice: &[f32], gain: f32) -> Vec<u8> {
    let beat = (HZ * song.micros as f32 / 1_000_000.).round() as usize;
    let mut mix = vec![[0.; 2]; RATE * seconds as usize];
    let mut sound = Vec::new();
    let mut noise = Rng(1516);
    for part in &song.tracks {
        let level = match part.channel {
            0 => 0.49,
            1 => 0.31,
            2 => 0.37,
            _ => 0.46,
        };
        let pan = part.pan as f32 / 127.;
        for &note in &part.notes {
            let start = song.frames(note.start);
            let hold = song.frames(note.len);
            let length = match (part.channel, note.pitch) {
                (9, 42) => RATE / 8,
                (9, _) => RATE / 2,
                (2, _) => hold + RATE / 8,
                _ => hold + RATE * 3 / 4,
            };
            sound.clear();
            sound.resize(length.min(mix.len() - start), 0.);
            if part.channel == 9 {
                percussion(&mut sound, note.pitch, &mut noise);
            } else {
                tone(&mut sound, note, part.program, hold);
            }
            // Smooth the end of every partially decayed sample to prevent a click.
            for (i, sample) in sound.iter_mut().rev().take(120).enumerate() {
                *sample *= i as f32 / 120.;
            }
            let gain = level * note.velocity as f32 / 100.;
            let left = gain * (1. - pan).sqrt();
            let right = gain * pan.sqrt();
            for (frame, &sample) in mix[start..].iter_mut().zip(&sound) {
                frame[0] += sample * left;
                frame[1] += sample * right;
            }
        }
    }
    // Keep the singer centered. A fast attack, slower release ducks the backing
    // at most 22% during active singing, preserving instrumental interludes.
    let mut activity = 0.;
    for (frame, &sample) in mix.iter_mut().zip(voice) {
        let target = (sample.abs() * 12.).min(1.);
        activity += (target - activity) * if target > activity { 0.007 } else { 0.0004 };
        for side in frame {
            *side = *side * (1. - 0.22 * activity) + sample * gain * 1.25;
        }
    }
    room(&mut mix, beat);
    encode(mix)
}
