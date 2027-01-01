//! Turn a dry reading of the lyrics into a tuned vocal. All offsets are mono
//! samples at 24 kHz. No phoneme library, speaker embedding or network needed.
use std::f32::consts::{PI, TAU};

const RATE: usize = 24_000;
const MS: usize = RATE / 1000;
const HOP: usize = 10 * MS;
const NO_VOICE: &str = "未检测到清晰人声，请靠近麦克风，按歌词逐字清楚朗读";
const TOO_SHORT: &str = "人声录音太短，请慢一点读完全部歌词，字与字之间稍作停顿";

#[derive(Clone, Copy)]
pub(super) struct Note {
    pub start: usize,
    pub end: usize,
    pub hz: f32,
}

#[derive(Clone, Copy, Default)]
struct Frame {
    rms: f32,
    period: f32,
    clarity: f32,
}

// Work at 6 kHz only for the period search. Compare windows centred around
// the same instant for all lags. Pick the first convincing local peak, not
// the strongest integer multiple of the glottal period.
fn pitch(signal: &[f32], at: usize) -> (f32, f32) {
    const MIN: usize = 12;
    const MAX: usize = 92;
    let mut corr = [0.; MAX + 2];
    let mut best = 0_f32;
    for (lag, c) in corr.iter_mut().enumerate().skip(MIN - 1) {
        let begin = at - 60 - lag / 2;
        let x = &signal[begin..begin + 120 + lag];
        let (mut xy, mut energy) = (0., 1e-12);
        for (&a, &b) in x.iter().zip(&x[lag..]) {
            xy += a * b;
            energy += a * a + b * b;
        }
        *c = 2. * xy / energy;
        best = best.max(*c);
    }
    for i in MIN..=MAX {
        let (l, c, r) = (corr[i - 1], corr[i], corr[i + 1]);
        if c >= (best - 0.12).max(0.48) && c >= l && c > r {
            let offset = 0.5 * (r - l) / (2. * c - l - r).max(1e-7);
            return ((i as f32 + offset.clamp(-0.5, 0.5)) * 4., c);
        }
    }
    (0., 0.)
}

fn analyze(x: &[f32]) -> Result<(Vec<Frame>, f32), String> {
    let mut frames: Vec<_> = x
        .chunks(HOP)
        .map(|s| Frame {
            rms: (s.iter().map(|v| v * v).sum::<f32>() / s.len() as f32).sqrt(),
            ..Frame::default()
        })
        .collect();
    let mut levels: Vec<_> = frames.iter().map(|f| f.rms).collect();
    levels.sort_unstable_by(f32::total_cmp);
    let peak = levels[levels.len() - 1];
    let level = levels[levels.len() * 4 / 5].max(peak * 0.15);
    if peak < 0.0015 {
        return Err(NO_VOICE.into());
    }
    // Ignore room noise between lines. Limit the gate so that quiet consonants
    // survive recordings with no leading or trailing silence.
    let floor = (1.6 * levels[levels.len() / 10]).clamp(level * 0.02, peak * 0.09);
    let mut low = vec![0.; 120];
    low.extend(
        x.chunks_exact(4)
            .map(|c| (c[0] + c[1] + c[2] + c[3]) * 0.25),
    );
    // The last frame may have as few as one sample.
    low.resize(low.len() + 150, 0.);
    let mut voiced = 0;
    for (i, f) in frames.iter_mut().enumerate() {
        if f.rms <= floor {
            f.rms = 0.;
        } else if f.rms > level * 0.04 {
            (f.period, f.clarity) = pitch(&low, 120 + i * (HOP / 4) + HOP / 8);
            if f.clarity > 0.60 {
                voiced += 1;
            }
        }
    }
    if voiced < 3 {
        return Err(NO_VOICE.into());
    }
    Ok((frames, level))
}

// Align N equally weighted syllables to the reading using dynamic programming.
// Count voiced time more than breaths and count silence very little. This
// tolerates a pause between lines without assigning a note to the silence.
fn boundaries(frames: &[Frame], level: f32, count: usize) -> Result<Vec<usize>, String> {
    let first = frames
        .iter()
        .position(|f| f.rms > level * 0.025)
        .ok_or(NO_VOICE)?;
    let end = frames.iter().rposition(|f| f.rms > level * 0.025).unwrap() + 1;
    let mut mass = vec![0.; end + 1];
    let mut costs = vec![0.; end + 1];
    for i in first..end {
        let f = frames[i];
        let magnitude = (f.rms / level).min(1.);
        mass[i + 1] = mass[i] + magnitude.sqrt() * (0.42 + 0.58 * f.clarity);
        // Prefer energy valleys before the next onset, including a fricative.
        let local = frames[i.saturating_sub(7)..(i + 8).min(end)]
            .iter()
            .map(|f| f.rms)
            .fold(level * 0.15, f32::max);
        costs[i] = f.rms / local + 0.65 * f.clarity + 0.25 * magnitude;
        if i > first {
            costs[i] += 0.4 * frames[i - 1].clarity;
        }
    }
    let unit = mass[end] / count as f32;
    if unit < 2. || end - first < 5 * count {
        return Err(TOO_SHORT.into());
    }
    let mut cuts = vec![end; count + 1];
    cuts[0] = first;
    // Retain only the best valley per 1/12th of a syllable. Costs stay bounded
    // even if the input includes long pauses between short spoken phrases.
    let mut candidates = vec![None; count * 12 + 1];
    for i in first + 1..end {
        let bucket = (mass[i] * 12. / unit) as usize;
        if candidates[bucket].is_none_or(|j| costs[i] < costs[j]) {
            candidates[bucket] = Some(i);
        }
    }
    let mut prev = vec![(first, 0.)];
    let mut history = Vec::new();
    for n in 1..=count {
        let mut layer = Vec::new();
        let mut links = Vec::new();
        let center = n * 12;
        let points = &candidates[center.saturating_sub(60)..(center + 61).min(candidates.len())];
        for i in points
            .iter()
            .flatten()
            .copied()
            .filter(|_| n < count)
            .chain((n == count).then_some(end))
        {
            let mut best = f32::INFINITY;
            let mut back = 0;
            for (k, &(j, cost)) in prev.iter().enumerate() {
                if i < j + 3 {
                    break;
                }
                let ratio = (mass[i] - mass[j]) / unit;
                if !(0.2..=2.7).contains(&ratio) {
                    continue;
                }
                let penalty = cost + 2.6 * (ratio - 1.).powi(2);
                if penalty < best {
                    best = penalty;
                    back = k;
                }
            }
            if best.is_finite() {
                layer.push((i, best + costs[i]));
                links.push((prev[back].0, back));
            }
        }
        if layer.is_empty() {
            return Err(TOO_SHORT.into());
        }
        prev = layer;
        history.push(links);
    }
    let mut k = 0;
    for n in (0..count).rev() {
        (cuts[n], k) = history[n][k];
    }
    // Attach an unvoiced burst (e.g. sh, f) to the following vowel. Without
    // this step, a minimum just *after* the burst can put the consonant on the
    // wrong side of a rest. Keep a short release on the previous syllable.
    for n in 1..count {
        let cut = cuts[n];
        let lower = (cuts[n - 1] + 3).max(cut.saturating_sub(12));
        let mut i = cut;
        while i > lower && frames[i - 1].clarity == 0. && frames[i - 1].rms > 0. {
            i -= 1;
        }
        if cut - i >= 3 {
            cuts[n] = i + 1;
        }
    }
    Ok(cuts)
}

// Pitch-synchronous analysis marks. Start at the loudest voiced pulse and
// lock to matching waveforms in both directions to avoid phase jumps.
fn marks(x: &[f32], frames: &[Frame], anchor: usize) -> Vec<usize> {
    let center = (anchor * HOP + HOP / 2).min(x.len() - 1);
    let radius = (frames[anchor].period as usize / 2).max(1);
    let seed = (center.saturating_sub(radius)..(center + radius).min(x.len()))
        .max_by(|&i, &j| x[i].abs().total_cmp(&x[j].abs()))
        .unwrap();
    let mut points = Vec::new();
    for direction in [-1, 1] {
        let mut pos = seed;
        let mut period = frames[anchor].period;
        loop {
            let estimate = frames[pos / HOP].period;
            if estimate > 0. {
                period = 0.2 * period + 0.8 * estimate;
            }
            let expected = pos as isize + direction * period.round() as isize;
            if expected < 0 || expected >= x.len() as isize {
                break;
            }
            let expected = expected as usize;
            let search = (period * 0.19) as usize;
            let half = (period * 0.38) as usize;
            let mut next = expected;
            let mut best = f32::NEG_INFINITY;
            for i in expected.saturating_sub(search)..=(expected + search).min(x.len() - 1) {
                let l = half.min(i).min(pos);
                let r = half.min(x.len() - 1 - i.max(pos));
                let (mut dot, mut energy) = (0., 1e-10);
                for k in (0..=l + r).step_by(4) {
                    let a = x[pos - l + k];
                    let b = x[i - l + k];
                    dot += a * b;
                    energy += a * a + b * b;
                }
                let quality =
                    2. * dot / energy - 4. * (i.abs_diff(expected) as f32 / period).powi(2);
                if quality > best {
                    best = quality;
                    next = i;
                }
            }
            points.push(next);
            pos = next;
        }
        if direction < 0 {
            points.reverse();
            points.push(seed);
        }
    }
    points
}

fn ramp(t: f32) -> f32 {
    let a = t.clamp(0., 1.);
    a * a * (3. - 2. * a)
}

// Preserve the consonant and release lengths, stretching mainly the vowel.
// Hann-window overlap-add moves the glottal pulses to the target pitch without
// resampling individual pulses, retaining the speaker's formant envelope.
fn render(x: &[f32], frames: &[Frame], y: &mut [f32], hz: f32, glide: f32) {
    let strength = |f: &Frame| f.rms * f.clarity;
    let anchor = (0..frames.len())
        .max_by(|&i, &j| strength(&frames[i]).total_cmp(&strength(&frames[j])))
        .unwrap();
    if frames[anchor].period == 0. {
        // A whispered consonant has no pitch. Keep its original articulation.
        for (a, b) in y.iter_mut().zip(x) {
            *a = *b;
        }
        return;
    }
    let voiced = |f: &Frame| strength(f) > strength(&frames[anchor]) * 0.14;
    let lead = frames.iter().position(voiced).unwrap() * HOP;
    let tail = x
        .len()
        .saturating_sub((frames.iter().rposition(voiced).unwrap() + 1) * HOP);
    let onset = lead.min(y.len() * 2 / 5);
    let coda = tail.min(y.len() / 5);
    let hold = y.len() - onset - coda;
    let sustain = x.len() - lead - tail;
    let pulses = marks(x, frames, anchor);
    let mut weights = vec![0.; y.len()];
    let mut at = onset as f32;
    while at < (onset + hold) as f32 {
        let dst = at as usize;
        let t = (at - onset as f32) / RATE as f32;
        // Ease into the pitch and bring vibrato in only on sustained notes.
        let bend = glide * (1. - ramp(t / 0.075));
        let vibrato = 0.011 * ramp((t - 0.12) / 0.23) * (t * TAU * 5.25).sin();
        let period = RATE as f32 / (hz * (1. + bend + vibrato));
        let u = (dst - onset) as f32 / hold as f32;
        let inner = (sustain.saturating_sub(HOP) / 2).min(2 * HOP);
        let src = lead + inner + (u * (sustain - 2 * inner) as f32) as usize;
        let k = pulses.partition_point(|&p| p < src);
        let src = if k == pulses.len() || (k > 0 && src - pulses[k - 1] < pulses[k] - src) {
            pulses[k - 1]
        } else {
            pulses[k]
        };
        let width = frames[src / HOP].period.clamp(period * 0.72, period * 1.28) as usize;
        let l = width.min(src).min(dst);
        let r = width.min(x.len() - 1 - src).min(y.len() - 1 - dst);
        for i in 0..=l + r {
            let w = 0.5 + 0.5 * ((i as f32 - l as f32) * PI / width as f32).cos();
            y[dst - l + i] += w * x[src - l + i];
            weights[dst - l + i] += w;
        }
        at += period;
    }
    let len = y.len();
    let join = (10 * MS).min(hold / 3);
    for (i, v) in y.iter_mut().enumerate() {
        *v /= weights[i].max(0.48);
        let from_end = len - 1 - i;
        if lead > 0 && i < onset + join {
            let mix = ramp((i as f32 - onset as f32) / join as f32);
            *v = mix * *v
                + (1. - mix)
                    * x[((i as u64 * lead as u64 / onset as u64) as usize).min(x.len() - 1)];
        } else if tail > 0 && from_end < coda + join {
            let mix = ramp((from_end as f32 - coda as f32) / join as f32);
            *v = mix * *v
                + (1. - mix)
                    * x[(x.len() - 1)
                        .saturating_sub((from_end as u64 * tail as u64 / coda as u64) as usize)];
        }
    }
}

pub(super) fn sing(samples: &[f32], notes: &[Note], frames: usize) -> Result<Vec<f32>, String> {
    if samples.len() > 120 * RATE || samples.iter().any(|&s| !s.is_finite() || s.abs() > 4.) {
        return Err("请使用两分钟以内的有效单声道人声录音".into());
    }
    if notes.is_empty()
        || notes.len() > 512
        || frames > 60 * RATE
        || notes.iter().any(|n| {
            !(60.0..=1200.0).contains(&n.hz)
                || n.end > frames
                || n.end.saturating_sub(n.start) < 20 * MS
        })
        || notes.windows(2).any(|w| w[0].end > w[1].start)
    {
        return Err("人声音符超出允许的音域、数量或时长".into());
    }
    if samples.len() < 60 * MS * notes.len() {
        return Err(TOO_SHORT.into());
    }
    let mut dc = samples[0];
    let x: Vec<_> = samples
        .iter()
        .map(|&s| {
            dc += 0.012 * (s - dc);
            s - dc
        })
        .collect();
    let (analysis, level) = analyze(&x)?;
    let cuts = boundaries(&analysis, level, notes.len())?;
    let mut output = vec![0.; frames];
    for (idx, n) in notes.iter().enumerate() {
        let (mut a, mut b) = (cuts[idx], cuts[idx + 1]);
        while b - a > 3 && analysis[a].rms < level * 0.02 {
            a += 1;
        }
        while b - a > 3 && analysis[b - 1].rms < level * 0.02 {
            b -= 1;
        }
        let glide = if idx > 0 && n.start - notes[idx - 1].end < 45 * MS {
            ((notes[idx - 1].hz / n.hz - 1.) * 0.25).clamp(-0.055, 0.055)
        } else {
            -0.018
        };
        let y = &mut output[n.start..n.end];
        render(
            &x[a * HOP..(b * HOP).min(x.len())],
            &analysis[a..b],
            y,
            n.hz,
            glide,
        );
        // Repeating a pitch-synchronous window can introduce a new DC offset,
        // especially when the target is much higher than the speaker's pitch.
        let mut baseline = 0.;
        for sample in y.iter_mut() {
            baseline += 0.012 * (*sample - baseline);
            *sample -= baseline;
        }
        let len = y.len();
        let rms = (y.iter().map(|v| v * v).sum::<f32>() / len as f32).sqrt();
        let gain = 0.19 / rms.max(level * 0.2);
        for (i, v) in y.iter_mut().enumerate() {
            let fade =
                ramp(i as f32 / (MS * 4) as f32) * ramp((len - 1 - i) as f32 / (MS * 12) as f32);
            let sample = *v * fade * gain;
            *v = sample / (1. + sample * sample).sqrt();
        }
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vowel(hz: f32, harmonic: f32, frames: usize) -> Vec<f32> {
        (0..frames)
            .map(|i| {
                let phase = TAU * hz * i as f32 / RATE as f32;
                (phase.cos() + harmonic * (phase * 3.).cos()) * 0.35
            })
            .collect()
    }

    fn tone_power(x: &[f32], hz: f32) -> f32 {
        let (mut sine, mut cosine) = (0., 0.);
        for (i, s) in x.iter().enumerate() {
            let phase = TAU * hz * i as f32 / RATE as f32;
            sine += phase.sin() * s;
            cosine += phase.cos() * s;
        }
        2. * sine.hypot(cosine) / x.len() as f32
    }

    #[test]
    fn raises_and_lowers_pitch_without_changing_note_lengths_or_filling_rests() {
        let mut reading = vec![0.; 10 * HOP];
        reading.extend(vowel(180., 0.35, 21 * HOP));
        reading.extend((0..35 * HOP).map(|i| 0.002 * (0.1 * i as f32).sin()));
        reading.extend(vowel(260., 0.35, 26 * HOP));
        reading.extend(vec![0.; 7 * HOP]);
        let (analysis, level) = analyze(&reading).unwrap();
        let cuts = boundaries(&analysis, level, 2).unwrap();
        assert!((31..=66).contains(&cuts[1]));
        let notes = [
            Note {
                start: 0,
                end: 40 * HOP,
                hz: 280.,
            },
            Note {
                start: 50 * HOP,
                end: 100 * HOP,
                hz: 200.,
            },
        ];
        let sung = sing(&reading, &notes, RATE).unwrap();
        assert_eq!(sung.len(), RATE);
        assert!(sung.iter().all(|s| s.is_finite() && s.abs() <= 1.));
        assert!(sung[40 * HOP - 1..=50 * HOP].iter().all(|s| *s == 0.));
        for (note, old_hz) in notes.iter().zip([180., 260.]) {
            let sustain = &sung[note.start + 10 * HOP..note.start + 30 * HOP];
            let wanted = tone_power(sustain, note.hz);
            assert!(wanted > 0.14, "{} Hz amplitude: {wanted}", note.hz);
            assert!(tone_power(sustain, old_hz) < 0.1 * wanted);
            let offset = sustain.iter().sum::<f32>() / sustain.len() as f32;
            assert!(offset.abs() < 0.005, "{} Hz offset: {offset}", note.hz);
        }
    }

    #[test]
    fn preserves_timbre_and_unpitched_attack() {
        let mut state = 21_u32;
        let fricative: Vec<f32> = (0..7 * HOP)
            .map(|_| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                0.15 * state as i32 as f32 / i32::MAX as f32
            })
            .collect();
        let render = |harmonic| {
            let reading = [fricative.clone(), vowel(190., harmonic, 17 * HOP + 1)].concat();
            sing(
                &reading,
                &[Note {
                    start: 0,
                    end: RATE / 2,
                    hz: 200.,
                }],
                RATE / 2,
            )
            .unwrap()
        };
        let bright = render(0.8);
        let dark = render(0.);
        let similar = fricative[HOP..5 * HOP]
            .iter()
            .zip(&bright[HOP..5 * HOP])
            .filter(|(x, y)| x.signum() == y.signum())
            .count();
        assert!(similar > 4 * HOP * 9 / 10);
        let overtone = |v: &[f32]| tone_power(&v[15 * HOP..35 * HOP], 600.);
        assert!(overtone(&bright) > 0.06);
        assert!(overtone(&bright) > 5. * overtone(&dark));
    }

    #[test]
    fn rejects_silence_bad_input_and_overlaps() {
        let note = Note {
            start: 0,
            end: RATE,
            hz: 220.,
        };
        for invalid in [0., 0.2, f32::INFINITY, f32::NAN] {
            assert!(sing(&vec![invalid; RATE / 2], &[note], RATE).is_err());
        }
        let audio = vowel(124., 0.2, RATE / 2);
        assert!(sing(&audio[..HOP], &[note], RATE).is_err());
        assert!(sing(&audio, &[], RATE).is_err());
        assert!(sing(&audio, &[note, note], RATE).is_err());
        assert!(sing(&audio, &[note], usize::MAX).is_err());
        for bad in [
            Note {
                start: usize::MAX,
                ..note
            },
            Note {
                end: usize::MAX,
                ..note
            },
            Note { end: 1, ..note },
            Note {
                hz: f32::NAN,
                ..note
            },
        ] {
            assert!(sing(&audio, &[bad], RATE).is_err());
        }
    }

    #[test]
    fn minimum_clip_and_partial_frame_never_overrun() {
        for trailing in [0, 1, 2, HOP / 2, HOP - 1] {
            let input = vowel(125., 0.2, 6 * HOP + trailing);
            for hz in [60., 1200.] {
                let note = Note {
                    start: 0,
                    end: 2 * HOP,
                    hz,
                };
                let output = sing(&input, &[note], 2 * HOP).unwrap();
                assert!(output.iter().any(|s| s.abs() > 0.05));
                assert!(output.iter().all(|s| s.is_finite()));
            }
        }
    }
}
