use super::Score;

pub(super) const PPQ: u32 = 240;
const BAR: u32 = PPQ * 4;
const EIGHTH: u32 = PPQ / 2;

#[derive(Clone, Copy)]
pub(super) struct Note {
    pub start: u32,
    pub len: u32,
    pub pitch: u8,
    pub velocity: u8,
}

pub(super) struct Track {
    pub channel: u8,
    pub program: u8,
    pub pan: u8,
    pub notes: Vec<Note>,
}

impl Track {
    fn new(channel: u8, program: u8, pan: u8) -> Self {
        Self {
            channel,
            program,
            pan,
            notes: vec![],
        }
    }

    fn play(&mut self, start: u32, len: u32, pitch: u8, velocity: u8) {
        self.notes.push(Note {
            start,
            len,
            pitch,
            velocity,
        });
    }
}

pub(super) struct Arrangement {
    pub tracks: [Track; 4],
    pub micros: u32,
    pub end: u32,
}

impl Score {
    pub(super) fn pitch(&self, degree: u8) -> u8 {
        let scale = if self.minor {
            [0, 2, 3, 5, 7, 8, 10]
        } else {
            [0, 2, 4, 5, 7, 9, 11]
        };
        let base = 55 + (self.key + 5) % 12;
        base + scale[usize::from((degree - 1) % 7)] + (degree - 1) / 7 * 12
    }

    pub(super) fn arrange(&self, seconds: u32) -> Arrangement {
        let micros = (60_000_000 + self.bpm / 2) / self.bpm;
        let end =
            ((seconds as u64 * 1_000_000 * PPQ as u64 + micros as u64 / 2) / micros as u64) as u32;
        let bars = end.saturating_sub(PPQ * 3) / BAR;
        let style = self.style.as_str();
        let solo = match self.instrument.as_str() {
            "电钢琴" => 4,
            "八音盒" => 10,
            "吉他" if style == "摇滚" => 29,
            "吉他" => 24,
            "合成器" => 81,
            _ => 0,
        };
        let backing = match style {
            "民谣" => 25,
            "电子" => 89,
            "轻音乐" => 48,
            "摇滚" => 30,
            "爵士" => 0,
            _ => 4,
        };
        let mut lead = Track::new(0, solo, 68);
        let mut chords = Track::new(1, backing, 43);
        let mut bass = Track::new(2, if style == "电子" { 38 } else { 33 }, 64);
        let mut drums = Track::new(9, 0, 74);
        // Jazz eighth notes swing at a 2:1 ratio. Ties can span multiple bars.
        let tick = |step: u32| {
            step * EIGHTH
                + if style == "爵士" && step % 2 == 1 {
                    PPQ / 6
                } else {
                    0
                }
        };
        let degree = |step: u32| self.melody[step as usize % self.melody.len()];
        let phrases = self
            .melody
            .chunks_exact(32)
            .map(|phrase| phrase.iter().all(|&n| n <= 10))
            .collect::<Vec<_>>();
        for step in 0..bars * 8 {
            let d = degree(step);
            if d < 1 {
                continue;
            }
            let mut stop = step + 1;
            while stop < bars * 8 && degree(stop) == -1 {
                stop += 1;
            }
            let velocity = match step % 8 {
                0 => 100,
                4 => 94,
                2 | 6 => 87,
                _ => 80,
            };
            let mut pitch = self.pitch(d as u8);
            // Lift an entire returning phrase, keeping its original intervals intact.
            let phrase = step as usize / 32;
            if phrase >= phrases.len()
                && phrase % 2 == 1
                && phrase * 32 >= bars as usize * 4
                && phrases[phrase % phrases.len()]
            {
                pitch += 12;
            }
            lead.play(tick(step), tick(stop) - tick(step) - 10, pitch, velocity);
        }
        for bar in 0..bars {
            let root = self.chords[bar as usize % self.chords.len()];
            let base = bar * BAR;
            let intro = bars >= 6 && bar == 0;
            let bridge = bars >= 12 && bar == bars / 2;
            let strong = bar >= bars / 2 && !bridge;
            let strength = if strong { 64 } else { 52 };
            // Invert the chords into a compact middle register for smooth voice leading.
            let mut notes =
                [root, root + 2, root + 4, root + 6].map(|d| 49 + (self.pitch(d) - 49) % 12);
            let len = if style == "爵士" { 4 } else { 3 };
            notes[..len].sort_unstable();
            let low = 33 + (self.pitch(root) - 33) % 12;
            match style {
                "民谣" => {
                    for (i, idx) in [0, 1, 2, 1, 3, 2, 1, 2].into_iter().enumerate() {
                        let pitch = if idx == 3 { notes[0] + 12 } else { notes[idx] };
                        chords.play(
                            base + tick(i as u32),
                            if i == 7 { 108 } else { 216 },
                            pitch,
                            strength - (i % 3) as u8 * 5,
                        );
                    }
                }
                "电子" | "摇滚" => {
                    let pattern: &[u32] = if style == "电子" {
                        &[1, 3, 5, 7]
                    } else {
                        &[0, 3, 4, 6]
                    };
                    for &step in pattern {
                        for &pitch in &notes[..len] {
                            chords.play(base + tick(step), 105, pitch, strength - 9);
                        }
                    }
                }
                "爵士" | "流行" => {
                    let steps = if style == "爵士" {
                        [0, 3, 6]
                    } else {
                        [0, 3, 5]
                    };
                    for step in steps {
                        for (i, &pitch) in notes[..len].iter().enumerate() {
                            chords.play(base + tick(step) + 3 * i as u32, 197, pitch, strength - 8);
                        }
                    }
                }
                _ => {
                    for &pitch in &notes[..len] {
                        chords.play(base, BAR - 14, pitch, strength - 16);
                    }
                }
            }
            if !intro && !bridge {
                let rhythm: &[u32] = match style {
                    "爵士" | "摇滚" => &[0, 2, 4, 6],
                    "电子" => &[0, 3, 4, 7],
                    "轻音乐" => &[0],
                    _ => &[0, 4],
                };
                for (i, &step) in rhythm.iter().enumerate() {
                    let next = rhythm.get(i + 1).copied().unwrap_or(8);
                    let pitch = match (style, i) {
                        ("爵士", 1) => 36 + (self.pitch(root + 2) - 36) % 12,
                        ("爵士", 3) => low + 12,
                        (_, _) if i != 0 && step == 4 && bar % 2 == 1 => {
                            low + (self.pitch(root + 4) - self.pitch(root))
                        }
                        _ => low,
                    };
                    bass.play(
                        base + tick(step),
                        tick(next) - tick(step) - 16,
                        pitch,
                        strength + 15,
                    );
                }
                if self.drums {
                    for step in 0..8 {
                        let t = base + tick(step);
                        let kick = match style {
                            "电子" => step % 2 == 0,
                            "爵士" => step == 0 || step == 5,
                            "摇滚" => matches!(step, 0 | 3 | 4 | 7),
                            _ => step == 0 || step == 4 || (strong && step == 3),
                        };
                        if kick {
                            drums.play(t, 79, 36, strength + 32);
                        }
                        if step % 4 == 2 {
                            drums.play(t, 75, 38, strength + 12);
                        }
                        let hat = if step == 7 && bar % 4 == 3 { 46 } else { 42 };
                        drums.play(
                            t,
                            52,
                            hat,
                            if step % 2 == 0 {
                                strength - 17
                            } else {
                                strength - 30
                            },
                        );
                    }
                }
            }
        }
        // Reserve at least three beats, even at short lengths, for a tonic and its decay.
        let ending = bars * BAR;
        let last = lead.notes.last().map_or(70, |n| n.pitch);
        let tonic = self.pitch(1);
        let hold = (end - ending) * 2 / 3;
        let pickup = if end - ending >= PPQ * 5 { PPQ * 2 } else { 0 };
        if pickup > 0 {
            lead.play(ending, PPQ - 10, self.pitch(5), 84);
            lead.play(ending + PPQ, PPQ - 10, self.pitch(3), 76);
        }
        lead.play(
            ending + pickup,
            hold - pickup / 2,
            if last > tonic + 5 { tonic + 12 } else { tonic },
            91,
        );
        for (i, d) in [1, 3, 5].into_iter().enumerate() {
            chords.play(ending + i as u32 * 11, hold, self.pitch(d) - 12, 51);
        }
        bass.play(ending, hold, tonic - 24, 68);
        if self.drums {
            drums.play(ending, 80, 36, 73);
        }
        Arrangement {
            tracks: [lead, chords, bass, drums],
            micros,
            end,
        }
    }
}
