//! Fit a lyric to the arranged lead. PCM, lyric timestamps and MIDI all follow
//! one monophonic timeline, including the rests between phrases.
use super::{
    Score,
    arrangement::{Arrangement, Note, PPQ},
    midi, synth,
    synth::RATE,
    vocal,
};

pub struct Song {
    pub wav: Vec<u8>,
    pub midi: Vec<u8>,
    /// Start time in milliseconds for each nonempty lyric line.
    pub lines: Vec<u32>,
}

pub(super) struct Syllable<'a> {
    pub text: &'a str,
    pub line: usize,
    pub note: Note,
}

// Count one note per Han character, digit or English word. A user can split
// polysyllabic words with spaces or hyphens. Retain punctuation in MIDI.
fn tokenize(lyrics: &str, seconds: u32) -> Result<Vec<Syllable<'_>>, String> {
    if lyrics.len() > 8192 || lyrics.chars().any(|c| c.is_control() && !c.is_whitespace()) {
        return Err("歌词太长或包含无效字符，请重新输入".into());
    }
    let mut words = Vec::new();
    for (line, text) in lyrics
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .enumerate()
    {
        let mut starts = vec![];
        let mut latin = false;
        for (i, c) in text.char_indices() {
            if c.is_alphanumeric() && !(latin && c.is_ascii_alphabetic()) {
                starts.push(if starts.is_empty() { 0 } else { i });
            }
            latin = c.is_ascii_alphabetic()
                || (latin
                    && matches!(c, '\'' | '’')
                    && text[i + c.len_utf8()..]
                        .starts_with(|next: char| next.is_ascii_alphabetic()));
        }
        if starts.is_empty() {
            return Err(format!("第 {} 行缺少可演唱的文字", line + 1));
        }
        if words.len() + starts.len() > seconds as usize * 4 {
            return Err(format!(
                "{seconds} 秒最多可唱 {} 字，请精简歌词或延长时长",
                seconds * 4
            ));
        }
        starts.push(text.len());
        for pair in starts.windows(2) {
            words.push(Syllable {
                text: &text[pair[0]..pair[1]],
                line,
                note: Note {
                    start: 0,
                    len: 0,
                    pitch: 0,
                    velocity: 0,
                },
            });
        }
    }
    if words.is_empty() {
        return Err("请先填写歌词".into());
    }
    Ok(words)
}

fn fit(score: &Score, song: &mut Arrangement, words: &mut [Syllable<'_>], high: bool) {
    let lead = &mut song.tracks[0].notes;
    let ticks = |ms: u32| (PPQ * 1000 * ms + song.micros / 2) / song.micros;
    let n = words.len();
    // Leave a pickup and room for the final decay. Give each syllable enough
    // time for consonants before dividing the remaining space by phrase weight.
    let weights: Vec<u32> = words
        .iter()
        .enumerate()
        .map(|(i, s)| {
            if i + 1 == n {
                23
            } else if words[i + 1].line != s.line {
                20
            } else if s.text.trim_end().ends_with(|c: char| !c.is_alphanumeric()) {
                16
            } else {
                10
            }
        })
        .collect();
    let total: u32 = weights.iter().sum();
    let min = ticks(190);
    let intro = (song.end / 12 / PPQ).clamp(1, 4) * PPQ;
    let end = (song.end - ticks(460)).min(intro + total * ticks(65));
    let flex = end - intro - n as u32 * min;
    let mut start = intro;
    let mut used = 0;
    let grid = if score.style == "爵士" {
        PPQ / 3
    } else {
        PPQ / 4
    };
    let low: u8 = if high { 55 } else { 43 };
    let mut last = low + 6;
    let cadence = (song.end - PPQ * 3) / (PPQ * 4) * (PPQ * 4);
    for (i, (s, weight)) in words.iter_mut().zip(weights).enumerate() {
        used += weight;
        let count = i as u32 + 1;
        let ideal = intro + count * min + (flex * used + total / 2) / total;
        // Prefer a nearby onset from the original score over a rigid grid.
        let next = if i + 1 == n {
            end
        } else {
            let snap = lead
                .iter()
                .map(|t| t.start)
                .min_by_key(|&t| t.abs_diff(ideal))
                .filter(|&t| t.abs_diff(ideal) <= (PPQ / 4).min(ticks(105)))
                .unwrap_or_else(|| (ideal + grid / 2) / grid * grid);
            snap.clamp(start + min, end - (n as u32 - count) * min)
        };
        let source = lead.iter().rev().find(|t| t.start <= start);
        let degree = score.chords[(start / (PPQ * 4)) as usize % score.chords.len()];
        let root = if start >= cadence { 1 } else { degree };
        // Keep movement through instrumental rests and long held notes. Resolve
        // to the current chord root (the tonic during the closing cadence).
        let desired = if i + 1 == n {
            score.pitch(root) % 12
        } else if let Some(t) = source.filter(|t| start < t.start + (t.len + PPQ / 2).min(PPQ)) {
            t.pitch % 12
        } else {
            score.pitch(root + [0, 2, 4, 2][i % 4]) % 12
        };
        // Keep each pitch class from the score, choosing the nearest octave in
        // the singer's register instead of copying instrumental octave jumps.
        let pitch = (low..=low + 15)
            .filter(|k| k % 12 == desired)
            .min_by_key(|&k| k.abs_diff(last))
            .unwrap();
        let length = next - start;
        let gap = if weight >= 16 && i + 1 != n {
            (length / 5).min(ticks(230))
        } else {
            ticks(10)
        };
        s.note = Note {
            start,
            len: length - gap,
            pitch,
            velocity: if start % PPQ == 0 { 98 } else { 86 },
        };
        start = next;
        last = pitch;
    }
    // Keep the instrumental introduction and outro, clearing only the sung bars.
    lead.retain_mut(|note| {
        if note.start < intro {
            note.len = note.len.min(intro - note.start);
            true
        } else {
            note.start >= end
        }
    });
}

/// `voice` is mono 24 kHz i16 PCM of the words being sung. `parts` contains
/// per-line sample counts, or is empty for a single continuous recording.
pub fn song(
    score: &Score,
    seconds: u32,
    lyrics: &str,
    voice: &[i16],
    parts: &[usize],
    high: bool,
    gain: f32,
) -> Result<Song, String> {
    score.validate()?;
    if !matches!(seconds, 15 | 30 | 60) || !(0.3..=2.0).contains(&gain) {
        return Err("请检查演唱时长和人声音量".into());
    }
    if voice.is_empty() || voice.len() > 120 * RATE {
        return Err("请提供两分钟内的干声录音".into());
    }
    let mut words = tokenize(lyrics, seconds)?;
    let lines_count = words.last().unwrap().line + 1;
    if !parts.is_empty()
        && (parts.len() != lines_count
            || parts.contains(&0)
            || parts.iter().try_fold(0usize, |n, t| n.checked_add(*t)) != Some(voice.len()))
    {
        return Err("录音分段与歌词行数或长度不匹配".into());
    }
    let mut arrangement = score.arrange(seconds);
    fit(score, &mut arrangement, &mut words, high);
    let mut lines = Vec::with_capacity(lines_count);
    let mut notes = Vec::with_capacity(words.len());
    let mut singer = vec![0.; RATE * seconds as usize];
    let mut remaining = voice;
    let mut offset = 0;
    for (i, s) in words.iter().enumerate() {
        let note = s.note;
        let start = arrangement.frames(note.start);
        let end = arrangement.frames(note.start + note.len);
        if lines.len() == s.line {
            lines.push((start * 1000 / RATE) as u32);
        }
        if notes.is_empty() {
            offset = start;
        }
        notes.push(vocal::Note {
            start: start - offset,
            end: end - offset,
            hz: 440. * 2_f32.powf((note.pitch as f32 - 69.) / 12.),
        });
        if i + 1 == words.len() || (!parts.is_empty() && words[i + 1].line != s.line) {
            let count = parts.get(s.line).copied().unwrap_or(remaining.len());
            let (part, rest) = remaining.split_at(count);
            let samples: Vec<_> = part.iter().map(|&v| v as f32 / 32768.).collect();
            let rendered = vocal::sing(&samples, &notes, end - offset).map_err(|e| {
                if parts.is_empty() {
                    e
                } else {
                    format!("第 {} 行 · {e}", s.line + 1)
                }
            })?;
            singer[offset..end].copy_from_slice(&rendered);
            notes.clear();
            remaining = rest;
        }
    }
    Ok(Song {
        wav: synth::render(&arrangement, seconds, &singer, gain),
        midi: midi::render(&arrangement, &words),
        lines,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::music::{STYLES, compose};

    #[test]
    fn words_preserve_punctuation_and_skip_empty_lines() {
        let units = tokenize(" 风，往北！ \r\n\nDon't turn a-way 2", 15).unwrap();
        let labels: Vec<_> = units.iter().map(|s| s.text).collect();
        assert_eq!(
            labels,
            ["风，", "往", "北！", "Don't ", "turn ", "a-", "way ", "2"]
        );
        assert_eq!(units[3].line, 1);
        for lyrics in [" ", "风\n。", "a\0", &"风".repeat(61), &"a".repeat(8193)] {
            assert!(tokenize(lyrics, 15).is_err());
        }
    }

    #[test]
    fn melody_is_bounded_at_both_density_and_tempo_limits() {
        for style in STYLES {
            for seconds in [15, 30, 60] {
                for bpm in [60, 97, 180] {
                    let mut score = compose("夜晚", style, seconds, bpm);
                    score.bpm = bpm;
                    for high in [true, false] {
                        for count in [1, seconds as usize * 4] {
                            let lyrics = "啊\n".repeat(count);
                            let mut syllables = tokenize(&lyrics, seconds).unwrap();
                            let mut a = score.arrange(seconds);
                            fit(&score, &mut a, &mut syllables, high);
                            let range = if high { 55..=70 } else { 43..=58 };
                            let mut last = 0;
                            for s in syllables {
                                let n = s.note;
                                assert!(n.start >= last && a.frames(n.len) >= RATE * 14 / 100);
                                last = n.start + n.len;
                                assert!(range.contains(&n.pitch) && last < a.end);
                                assert!(
                                    a.tracks[0].notes.iter().all(|lead| lead.start >= last
                                        || lead.start + lead.len <= n.start)
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn invalid_voice_inputs_are_rejected_before_mixing() {
        let score = compose("林间", "摇滚", 15, 4);
        let render = |samples: &[i16], parts: &[usize], gain| {
            song(&score, 15, "风\n雪", samples, parts, false, gain)
        };
        for bad in [&[2, 0][..], &[usize::MAX, 3], &[1], &[1, 2]] {
            assert!(render(&[0; 2], bad, 1.).err().unwrap().contains("分段"));
        }
        assert!(render(&[0; 9600], &[], 1.).is_err());
        assert!(render(&[0; 9600], &[], f32::NAN).is_err());
    }

    #[test]
    fn recording_mix_contains_synchronized_vocal_midi_and_line_cues() {
        let score = compose("林间", "摇滚", 15, 4);
        // Two dry test pulses, with and without the explicit boundary.
        let pcm: Vec<_> = (0..RATE)
            .map(|i| {
                let phase = std::f32::consts::TAU * i as f32 / RATE as f32;
                if i % (RATE / 2) < RATE * 2 / 5 {
                    (9000. * (phase * 172.).sin()) as i16
                } else {
                    0
                }
            })
            .collect();
        let render =
            |parts: &[usize], gain| song(&score, 15, "风\n雪", &pcm, parts, false, gain).unwrap();
        let song = render(&[RATE / 2, RATE / 2], 1.3);
        let quiet = render(&[RATE / 2, RATE / 2], 0.3);
        let continuous = render(&[], 1.3);
        assert_eq!(song.lines.len(), 2);
        assert_eq!(song.lines, continuous.lines);
        assert!(song.lines[0] < song.lines[1]);
        assert_eq!(song.wav.len(), 44 + 15 * RATE * 4);
        assert_eq!(&song.wav[0..4], b"RIFF");
        assert!(song.wav != quiet.wav);
        assert_eq!(song.midi, continuous.midi);
        assert_eq!(song.midi, quiet.midi);
        let bytes = &song.midi;
        assert!(bytes.windows(5).any(|s| s == b"Voice"));
        let mut tick = 0;
        let mut inputs = bytes[bytes.windows(2).position(|x| x == [0xc3, 0x35]).unwrap() + 2..]
            .iter()
            .copied();
        fn variable(bytes: &mut impl Iterator<Item = u8>) -> u32 {
            let mut v = 0;
            loop {
                let next = bytes.next().unwrap();
                v = (v << 7) | u32::from(next & 127);
                if next < 128 {
                    return v;
                }
            }
        }
        let timing = score.arrange(15);
        for (i, text) in ["风", "\r雪"].iter().enumerate() {
            tick += variable(&mut inputs);
            assert_eq!(song.lines[i], (timing.frames(tick) * 1000 / RATE) as u32);
            assert_eq!([inputs.next(), inputs.next()], [Some(0xff), Some(5)]);
            let len = variable(&mut inputs) as usize;
            assert_eq!(
                inputs.by_ref().take(len).collect::<Vec<_>>(),
                text.as_bytes()
            );
            assert_eq!([inputs.next(), inputs.next()], [Some(0), Some(0x93)]);
            let pitch = inputs.next();
            inputs.next();
            tick += variable(&mut inputs);
            assert_eq!(
                [inputs.next(), inputs.next(), inputs.next()],
                [Some(0x83), pitch, Some(0)]
            );
        }
        assert_eq!(tick + variable(&mut inputs), timing.end);
    }
}
