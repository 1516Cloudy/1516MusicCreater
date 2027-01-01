use super::{
    Score,
    arrangement::{Arrangement, PPQ},
    song::Syllable,
};

// Standard MIDI variable-length delta time, most significant seven bits first.
fn time(out: &mut Vec<u8>, ticks: u32) {
    for shift in [21, 14, 7] {
        if ticks >= 1 << shift {
            out.push((ticks >> shift) as u8 | 0x80);
        }
    }
    out.push((ticks & 127) as u8);
}

fn track(out: &mut Vec<u8>, mut data: Vec<u8>, remaining: u32) {
    time(&mut data, remaining);
    data.extend([0xff, 0x2f, 0]);
    out.extend(b"MTrk");
    out.extend((data.len() as u32).to_be_bytes());
    out.extend(data);
}

/// Standard MIDI File type 1, with separate tempo, melody, harmony, bass and percussion tracks.
pub fn midi(score: &Score, seconds: u32) -> Vec<u8> {
    if score.validate().is_err() || !(1..=60).contains(&seconds) {
        return vec![];
    }
    render(&score.arrange(seconds), &[])
}

pub(super) fn render(song: &Arrangement, syllables: &[Syllable<'_>]) -> Vec<u8> {
    let mut out = b"MThd\x00\x00\x00\x06\x00\x01".to_vec();
    let count = song.tracks.iter().filter(|t| !t.notes.is_empty()).count();
    out.extend((count as u16 + 1 + u16::from(!syllables.is_empty())).to_be_bytes());
    out.extend((PPQ as u16).to_be_bytes());
    let mut tempo = vec![0, 0xff, 0x51, 3];
    tempo.extend(&song.micros.to_be_bytes()[1..]);
    tempo.extend([0, 0xff, 0x58, 4, 4, 2, 24, 8]);
    track(&mut out, tempo, song.end);
    if !syllables.is_empty() {
        // Channel 4, General MIDI “Voice Oohs”. The exported melody and UTF-8
        // lyric events use precisely the same clock as the vocal renderer.
        let mut data = b"\0\xff\x03\x05Voice\0\xc3\x35".to_vec();
        let mut cursor = 0;
        let mut line = 0;
        for s in syllables {
            let n = s.note;
            time(&mut data, n.start - cursor);
            data.extend([0xff, 0x05]);
            time(&mut data, s.text.len() as u32 + u32::from(line != s.line));
            if line != s.line {
                data.push(b'\r');
                line = s.line;
            }
            data.extend(s.text.as_bytes());
            data.extend([0, 0x93, n.pitch, n.velocity]);
            time(&mut data, n.len);
            data.extend([0x83, n.pitch, 0]);
            cursor = n.start + n.len;
        }
        track(&mut out, data, song.end - cursor);
    }
    for part in &song.tracks {
        if part.notes.is_empty() {
            continue;
        }
        let mut events = vec![];
        for n in &part.notes {
            events.push((n.start, 0x90 | part.channel, n.pitch, n.velocity));
            events.push((n.start + n.len, 0x80 | part.channel, n.pitch, 0));
        }
        // At the same tick, release before retriggering the same pitch.
        events.sort_unstable();
        let mut data = vec![
            0,
            0xc0 | part.channel,
            part.program,
            0,
            0xb0 | part.channel,
            10,
            part.pan,
        ];
        let mut cursor = 0;
        for (tick, status, key, velocity) in events {
            time(&mut data, tick - cursor);
            data.extend([status, key, velocity]);
            cursor = tick;
        }
        track(&mut out, data, song.end - cursor);
    }
    out
}
