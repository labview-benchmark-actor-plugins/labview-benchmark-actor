# Capture frame-rate fixture (LBA-REQ-112)

`sandbox-fps-probe.json` is a real measurement of ffmpeg `gdigrab`, piped as PNG the way Capture LabVIEW Launch
pipes it (`-f image2pipe -c:v png`). It was taken in Windows Sandbox, whose desktop holds no customer data, on
2026-12-02. The host had 16 CPUs, a 2033x1112 desktop and ffmpeg 8.1.2. Each case ran for 10 seconds.

Each case records:

- `case`: the requested maximum frame rate and the output mode.
- `captured`: frames the grabber delivered.
- `written`: frames ffmpeg wrote.
- `dup`: copies ffmpeg added.
- `achievedFps`: (frames − 1) / elapsed seconds, from `arrivalsS`.
- `args`: the extra output arguments.
- `arrivalsS`: the `showinfo` `pts_time` of every grabbed frame, in seconds.

What it shows:

| Maximum | Output mode | Grabbed | Written | Copies | Achieved fps |
|---|---|---|---|---|---|
| 1.3 | default (CFR) or `-fps_mode passthrough` | 14 | 13 | 0 | 1.30 |
| 12.5 | default, `-fps_mode` or `-vsync passthrough` | 126 | 125 | 0 | 12.50 |
| 30 | default (CFR) | 147 | 300 | 155 | 14.52 |
| 30 | `-fps_mode passthrough` | 160 | 159 | 0 | 15.85 |

- A fractional maximum such as 12.5 or 1.3 is honoured.
- When the host takes in fewer frames than the maximum, the default constant-rate output pads to the maximum with
  copies: 300 written from 147 grabbed.
- Passthrough writes only the frames the grabber delivered. That is why the extension adds `-fps_mode passthrough`
  (ffmpeg 5.1 or later) or `-vsync passthrough` (older ffmpeg) to every piped capture.

`test/capture-platform.mjs` checks that `achievedFramesPerSecond` reproduces each case's `achievedFps` from its
arrivals.
