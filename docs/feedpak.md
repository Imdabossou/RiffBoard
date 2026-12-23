# The feedpak song format

A `.feedpak` holds one song: its audio, its charts and its artwork. The format comes from fee[dB]ack. This page describes the parts RiffBoard reads, for checking or hand-editing a pack; it isn't the full specification. Anything else in a pack is ignored.

A pack is a zip file, or a folder, whose name ends in `.feedpak`:

```text
Song.feedpak
├── manifest.yaml
├── arrangements/bass.json
├── stems/bass.ogg
├── stems/drums.ogg
├── lyrics.json
└── cover.jpg
```

Only `manifest.yaml` (or `manifest.yml`) has a fixed name. All times are in seconds from the start of the audio.

## Manifest

```yaml
title: My Song
artist: My Band
album: First Album
duration: 215.4
cover: cover.jpg
lyrics: lyrics.json
arrangements:
- {id: bass, name: Bass, type: bass, file: arrangements/bass.json, tuning: [0, 0, 0, 0]}
stems:
- {id: bass, file: stems/bass.ogg}
- {id: drums, file: stems/drums.ogg}
```

| Key | Meaning |
|---|---|
| `title`, `artist`, `album` | Text. A song without a title goes by its file name |
| `duration` | Length of the song |
| `cover` | Artwork: JPEG, PNG or WebP, up to 20 MB. `cover.jpg` if left out |
| `lyrics`, `song_timeline` | Files described below. Optional |
| `arrangements` | The parts. Each needs a `file`; `name`, `type`, `tuning`, `capo` and `centOffset` are optional, and the last three override the chart's own. Parts of type `drums` are skipped. Leaderboards go by a part's place in this list, so don't reorder it |
| `stems` | The audio. Each needs an `id` and a `file`, in a format browsers play; `default: off` starts it muted. A stem called `full` is the whole mix, and is only used if there are no others |
| `original_audio` | The audio of older packs that have no stems |

Paths are relative to the pack and can't lead out of it. Manifests can be up to 1 MB, nested up to 32 levels deep.

## Charts

One JSON file per arrangement (`.jsonc`, with comments, also works):

```json
{
  "tuning": [0, 0, 0, 0],
  "notes": [
    {"t": 4.0, "s": 1, "f": 5, "sus": 0.5},
    {"t": 4.6, "s": 0, "f": 7, "sl": 9, "ho": true}
  ],
  "chords": [
    {"t": 6.0, "id": 0, "notes": [{"s": 0, "f": 3}, {"s": 1, "f": 5}]}
  ],
  "templates": [{"name": "G5"}],
  "beats": [{"time": 4.0, "measure": 1}, {"time": 4.6, "measure": -1}],
  "sections": [{"time": 4.0, "name": "Verse"}],
  "anchors": [{"time": 4.0, "fret": 5, "width": 4}]
}
```

| Key | Meaning |
|---|---|
| `tuning` | Semitones from standard tuning for each string, lowest string first |
| `capo`, `centOffset` | Capo fret, and how far the song is off A440 in cents |
| `notes` | See below |
| `chords` | Notes played together. `id` is the chord's place in `templates`; a note without its own `t` takes the chord's |
| `templates` | Chord names (`displayName`, else `name`) |
| `beats` | `measure` is the bar number on a bar's first beat, -1 on the others |
| `sections` | Named parts of the song |
| `anchors` | Where the fretting hand sits. A hint: RiffBoard works hand positions out from the notes |

A note has a time `t`, a string `s` (0 is the lowest) and a fret `f` (0 is open). The rest is optional:

| Key | Meaning | Key | Meaning |
|---|---|---|---|
| `sus` | Sustain, in seconds | `mt` or `fhm` | Muted |
| `sl` | Fret a slide ends on | `tr` | Tremolo |
| `bn` | Bend, in semitones | `ac` | Accent |
| `ho`, `po` | Hammer-on, pull-off | `tp` | Tap |
| `hm` or `hp` | Harmonic | `vb` | Vibrato |
| `pm` | Palm mute | | |

## Timeline and lyrics

`song_timeline` names a JSON file with `beats` and `sections` for the whole song, which replace those in the charts. It needs both.

`lyrics` names a JSON list of words or syllables:

```json
[
  {"t": 12.0, "d": 0.3, "w": "Hel-"},
  {"t": 12.3, "d": 0.4, "w": "lo"},
  {"t": 12.8, "d": 0.5, "w": "there+"}
]
```

`t` is the time and `d` the length. A `-` at the end joins the next syllable on, and a `+` ends the line.
