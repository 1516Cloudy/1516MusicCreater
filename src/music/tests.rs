use super::{STYLES, Score, arrangement::PPQ, compose, midi, wav};

#[test]
fn prompt_and_seed_control_offline_composition() {
    let prompt = "雨夜，小调，八音盒，无鼓，88 BPM";
    let score = compose(prompt, "爵士", 30, 11);
    assert_eq!(score.bpm, 88);
    assert_eq!(score.instrument, "八音盒");
    assert!(score.minor && !score.drums);
    let replay = compose(prompt, "爵士", 30, 11);
    assert_eq!(midi(&score, 30), midi(&replay, 30));
    assert_ne!(score.melody, compose(prompt, "爵士", 30, 12).melody);
    let upbeat = compose("BPM：150，明亮大调，吉他和鼓", "流行", 15, 11);
    assert_eq!(upbeat.bpm, 150);
    assert_eq!(upbeat.instrument, "吉他");
    assert!(upbeat.drums && !upbeat.minor);
}

#[test]
fn reject_bad_scores_before_rendering() {
    let score = compose("海风", "民谣", 15, 12);
    let data = serde_json::to_value(&score).unwrap();
    for (field, bad) in [
        ("style", "其他".into()),
        ("instrument", "未知".into()),
        ("key", 12.into()),
        ("bpm", 0.into()),
        ("bpm", 181.into()),
        ("chords", vec![1, 2, 3, 8].into()),
        ("chords", vec![1; 17].into()),
        ("melody", vec![0; 32].into()),
        ("melody", vec![1; 33].into()),
        ("melody", vec![15; 32].into()),
    ] {
        let mut invalid = data.clone();
        invalid[field] = bad;
        let s: Score = serde_json::from_value(invalid).unwrap();
        assert!(s.validate().is_err(), "{field}");
        assert!(wav(&s, 30).is_empty() && midi(&s, 30).is_empty());
    }
    assert!(wav(&score, u32::MAX).is_empty() && midi(&score, 0).is_empty());
}

#[test]
fn arrangement_is_bounded_in_all_styles_at_extreme_tempos() {
    for style in STYLES {
        for seconds in [15, 30, 60] {
            for bpm in [60, 103, 180] {
                let mut score = compose("有鼓点的背景音乐", style, seconds, bpm);
                score.bpm = bpm;
                score.validate().unwrap();
                let song = score.arrange(seconds);
                let expected = seconds as u64 * 1_000_000 * PPQ as u64;
                assert!(
                    (song.end as u64 * song.micros as u64).abs_diff(expected)
                        <= song.micros as u64 / 2
                );
                for track in &song.tracks {
                    assert!(!track.notes.is_empty());
                    let mut releases = [0; 128];
                    for n in &track.notes {
                        assert!(n.len > 0 && n.start + n.len <= song.end);
                        assert!((1..=127).contains(&n.velocity));
                        assert!(
                            n.start >= releases[n.pitch as usize],
                            "{style} overlapping MIDI"
                        );
                        releases[n.pitch as usize] = n.start + n.len;
                    }
                }
                let last = song.tracks[0].notes.last().unwrap();
                assert_eq!(last.pitch % 12, score.key);
            }
        }
    }
}

#[test]
fn wave_is_stereo_pcm_of_exact_duration_with_signal_and_fade() {
    let score = compose("夜晚的街道", "电子", 15, 3);
    let bytes = wav(&score, 15);
    assert_eq!(&bytes[..4], b"RIFF");
    assert_eq!(&bytes[8..16], b"WAVEfmt ");
    assert_eq!(&bytes[20..24], &[1, 0, 2, 0]);
    assert_eq!(&bytes[24..28], &24_000u32.to_le_bytes());
    assert_eq!(&bytes[36..40], b"data");
    assert_eq!(bytes.len(), 44 + 15 * 24_000 * 4);
    let peak = bytes[44..]
        .chunks_exact(2)
        .map(|p| i16::from_le_bytes([p[0], p[1]]).unsigned_abs())
        .max()
        .unwrap();
    assert!((8_000..=32_000).contains(&peak));
    assert_eq!(&bytes[bytes.len() - 4..], &[0; 4]);
}

#[test]
fn midi_has_valid_track_boundaries_and_optional_drums() {
    let mut score = compose("爵士", "爵士", 60, 7);
    for drums in [true, false] {
        score.drums = drums;
        let bytes = midi(&score, 60);
        assert_eq!(&bytes[..4], b"MThd");
        let count = u16::from_be_bytes([bytes[10], bytes[11]]);
        assert_eq!(count, if drums { 5 } else { 4 });
        let mut at = 14;
        for _ in 0..count {
            assert_eq!(&bytes[at..at + 4], b"MTrk");
            let len = u32::from_be_bytes(bytes[at + 4..at + 8].try_into().unwrap());
            at += 8 + len as usize;
            assert_eq!(&bytes[at - 3..at], &[0xff, 0x2f, 0]);
        }
        assert_eq!(at, bytes.len());
    }
}
