"""
Nine to Fiveish - video assembly.

render_video(video, lines, scenes, files, fonts, out_path) builds one vertical 1080x1920 MP4 from
the scene images, the voiced lines, captions and code-generated sound effects.

video  : dict with 'id', 'hook', 'share'
lines  : list of dicts: line, scene, speaker, dialogue, inner, audio (local path or '')
scenes : list of dicts: scene, motion, sfx, image (local path), image_alt (local path or '' -> e.g. S4a)
fonts  : dict with 'bold', 'italic' (paths to .ttf)

Rules built in (from our format research):
- 1080x1920, 30 fps; hook caption in the first frame over moving picture.
- Captions on everything; <= 2 lines; reading speed kept near 17 characters/second or slower.
- Captions sit between 67% and 80% of the height: clear of the bottom UI and the right button column.
- Quiet synthetic sound effects and an optional code-made music loop; final mix loudness-normalised to -14 LUFS.
"""
import math
import os
import re
import subprocess
import wave

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

W, H, FPS, SR = 1080, 1920, 30, 48000
SAFE_X = 90                      # left/right text margin
CAPTION_CENTER_Y = int(H * 0.735)
HOOK_TOP_Y = int(H * 0.115)
SPEAKER_COLORS = {'Sam': (255, 214, 102), 'Greg': (140, 230, 225), 'Kai': (255, 166, 140), 'Mug': (255, 255, 255)}
NAVY = (28, 37, 64)


# ------------------------------------------------------------------ audio helpers

def read_wav(path):
    with wave.open(path, 'rb') as w:
        sr, ch, sw, n = w.getframerate(), w.getnchannels(), w.getsampwidth(), w.getnframes()
        raw = w.readframes(n)
    x = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        x = x.reshape(-1, ch).mean(axis=1)
    if sr != SR:
        t_old = np.arange(len(x)) / sr
        t_new = np.arange(int(len(x) * SR / sr)) / SR
        x = np.interp(t_new, t_old, x).astype(np.float32)
    return x


def voiced_span(x, thresh_db=-40.0, win=0.02):
    """Start and end (seconds) of the audible part, plus pauses >= 0.15 s inside it."""
    hop = int(SR * win)
    frames = len(x) // hop
    if frames == 0:
        return 0.0, len(x) / SR, []
    rms = np.sqrt(np.mean(x[:frames * hop].reshape(frames, hop) ** 2, axis=1) + 1e-12)
    db = 20 * np.log10(rms)
    on = db > thresh_db
    idx = np.nonzero(on)[0]
    if len(idx) == 0:
        return 0.0, len(x) / SR, []
    start, end = idx[0] * win, (idx[-1] + 1) * win
    pauses, run = [], 0
    for i in range(idx[0], idx[-1] + 1):
        if not on[i]:
            run += 1
        else:
            if run * win >= 0.15:
                pauses.append((i - run / 2) * win)
            run = 0
    return start, end, pauses


def rms_db(x):
    return 20 * np.log10(np.sqrt(np.mean(x ** 2) + 1e-12))


# ------------------------------------------------------------------ sound effects (synthetic)

_rng = np.random.default_rng(7)


def _env(n, attack, decay):
    t = np.arange(n) / SR
    return np.minimum(1.0, t / max(attack, 1e-4)) * np.exp(-t / decay)


def sfx_click():
    n = int(0.03 * SR)
    noise = _rng.standard_normal(n).astype(np.float32)
    noise = np.diff(noise, prepend=0)          # brighter
    return 0.5 * noise * _env(n, 0.0005, 0.004)


def sfx_typing(seconds=1.2):
    out = np.zeros(int(seconds * SR), np.float32)
    t = 0.0
    while t < seconds - 0.05:
        c = sfx_click() * _rng.uniform(0.5, 1.0)
        i = int(t * SR)
        out[i:i + len(c)] += c[:len(out) - i]
        t += _rng.uniform(0.06, 0.13)
    return out


def sfx_whoosh(seconds=0.55):
    n = int(seconds * SR)
    noise = _rng.standard_normal(n).astype(np.float32)
    # sweep a simple low-pass by changing the smoothing window
    out = np.zeros(n, np.float32)
    for k, w in enumerate(np.linspace(40, 6, 8)):
        seg = slice(k * n // 8, (k + 1) * n // 8)
        kern = np.ones(int(w)) / int(w)
        out[seg] = np.convolve(noise, kern, mode='same')[seg]
    env = np.sin(np.linspace(0, np.pi, n)) ** 2
    return 0.9 * out * env


def _tone(freqs, seconds, decay, amps=None):
    n = int(seconds * SR)
    t = np.arange(n) / SR
    amps = amps or [1.0] * len(freqs)
    x = sum(a * np.sin(2 * np.pi * f * t) for f, a in zip(freqs, amps))
    return (x * _env(n, 0.003, decay) / sum(amps)).astype(np.float32)


def sfx_ding():
    return 0.6 * _tone([1568, 3136, 2093], 0.9, 0.28, [1.0, 0.25, 0.35])


def sfx_chime():
    # descending two-note "invite received" that feels slightly ominous
    a = 0.55 * _tone([784, 1568], 0.45, 0.25, [1.0, 0.3])
    b = 0.55 * _tone([523, 1046], 0.8, 0.35, [1.0, 0.3])
    out = np.zeros(int(0.22 * SR) + len(b), np.float32)
    out[:len(a)] += a
    out[int(0.22 * SR):] += b
    return out


def sfx_toggle():
    out = np.zeros(int(0.08 * SR), np.float32)
    c1, c2 = sfx_click(), sfx_click() * 0.6
    out[:len(c1)] += c1
    out[int(0.035 * SR):int(0.035 * SR) + len(c2)] += c2
    return out


def sfx_sad_trombone():
    """Classic 'wah wah wah wahhh': four falling notes, the last one long with vibrato.
    Additive brass-like tone whose upper harmonics swell on each note (the 'wah')."""
    notes = [(233.08, 0.42), (220.00, 0.42), (207.65, 0.42), (196.00, 1.35)]   # Bb3 A3 Ab3 G3
    parts = []
    for k, (f0, dur) in enumerate(notes):
        n = int(dur * SR)
        t = np.arange(n) / SR
        last = k == len(notes) - 1
        scoop = 1 - 0.03 * np.exp(-t / 0.04)                      # slides up into the note
        vib = 1 + (0.018 * np.sin(2 * np.pi * 5.2 * t) * np.minimum(1, t / 0.35) if last else 0)
        droop = (1 - 0.035 * np.clip((t - 0.7) / 0.6, 0, 1)) if last else 1
        freq = f0 * scoop * vib * droop
        phase = 2 * np.pi * np.cumsum(freq) / SR
        wah = np.minimum(1, t / 0.12) * (np.exp(-np.maximum(0, t - 0.12) / (0.5 if last else 0.25)) * 0.6 + 0.4)
        x = np.zeros(n)
        for h in range(1, 14):
            bright = wah ** (0.6 + 0.25 * h)                       # high harmonics follow the wah
            x += (1.0 / h ** 0.9) * bright * np.sin(h * phase)
        amp = np.minimum(1, t / 0.03) * np.minimum(1, (dur - t) / (0.35 if last else 0.05))
        parts.append((x * amp).astype(np.float32))
    out = np.concatenate(parts)
    return 0.35 * out / np.max(np.abs(out))


def sfx_buzz(count=4):
    """Short alarm buzzes, e.g. one per deadline popping up."""
    one = int(0.13 * SR)
    t = np.arange(one) / SR
    tone = np.sign(np.sin(2 * np.pi * 180 * t)) * 0.6 + np.sin(2 * np.pi * 360 * t) * 0.4
    tone = (tone * np.minimum(1, t / 0.005) * np.minimum(1, (0.13 - t) / 0.02)).astype(np.float32)
    gap = int(0.2 * SR)
    out = np.zeros(gap * (count - 1) + one, np.float32)
    for k in range(count):
        out[k * gap:k * gap + one] += tone
    return 0.5 * out


def sfx_tick(seconds=2.0):
    """Quiet clock tick-tock: fills a silent inner-voice caption without stepping on it."""
    n = int(seconds * SR)
    out = np.zeros(n, np.float32)
    k = 0
    for at in np.arange(0.05, seconds - 0.05, 0.5):
        c = sfx_click() * (1.0 if k % 2 == 0 else 0.7)
        i = int(at * SR)
        out[i:i + len(c)] += c[:n - i]
        k += 1
    return out


def sfx_purr(seconds=3.0):
    """Cat purr: low rumble pulsing ~26 times a second, swelling on each breath."""
    n = int(seconds * SR)
    t = np.arange(n) / SR
    noise = np.cumsum(_rng.standard_normal(n)).astype(np.float32)
    noise -= np.convolve(noise, np.ones(480) / 480, mode='same')          # keep the low rumble
    noise /= (np.max(np.abs(noise)) + 1e-9)
    pulse = (0.5 + 0.5 * np.sin(2 * np.pi * 26 * t)) ** 3
    breath = 0.55 + 0.45 * np.sin(2 * np.pi * t / 1.4 - np.pi / 2) ** 2
    env = np.minimum(1, t / 0.3) * np.minimum(1, (seconds - t) / 0.4)
    return (0.9 * noise * pulse * breath * env).astype(np.float32)


def sfx_crickets(seconds=3.0):
    n = int(seconds * SR)
    t = np.arange(n) / SR
    out = np.zeros(n, np.float32)
    for start in np.arange(0.1, seconds - 0.3, 0.62):
        for j in range(3):                                         # chirp = 3 quick pulses
            a = start + j * 0.045
            m = (t >= a) & (t < a + 0.03)
            out[m] += (np.sin(2 * np.pi * 4300 * t[m]) * np.sin(np.pi * (t[m] - a) / 0.03)).astype(np.float32)
    return 0.4 * out


def room_tone(n):
    """Very quiet soft noise (n samples) so pauses never drop to digital silence."""
    x = np.cumsum(_rng.standard_normal(n)).astype(np.float32)     # brown-ish noise
    x -= np.convolve(x, np.ones(2400) / 2400, mode='same')         # remove drift
    return x / (np.max(np.abs(x)) + 1e-9)


def sfx_for_note(note):
    """Maps the free-text Scenes 'Sound effects / notes' to synthetic sounds. Returns [(name, offset_s)]."""
    n = (note or '').lower()
    out = []
    if 'ding' in n or 'notification' in n:
        out.append(('ding', 0.0))
    if 'chime' in n:
        out.append(('chime', 0.0))
    if 'typing' in n:
        out.append(('typing', 0.25))
    elif ('keyboard' in n or 'click' in n) and 'toggle' not in n:
        out.append(('click', 0.05))
    if 'whoosh' in n:
        out.append(('whoosh', 0.35))
    if 'toggle' in n:
        out.append(('toggle', None))      # placed at the screen fade
    if 'buzz' in n:
        out.append(('buzz1' if 'error' in n else 'buzz', 0.0))     # one error buzz, or four alarm buzzes
    if 'trombone' in n or 'wah wah' in n:
        out.append(('sad_trombone', 'after_change'))   # a beat after the visual change lands
    if 'cricket' in n:
        out.append(('crickets', 'after_change'))
    if 'purr' in n:
        out.append(('purr', 'after_change'))
    return out


SFX = {'click': sfx_click, 'typing': sfx_typing, 'whoosh': sfx_whoosh, 'ding': sfx_ding,
       'chime': sfx_chime, 'toggle': sfx_toggle, 'sad_trombone': sfx_sad_trombone, 'crickets': sfx_crickets,
       'buzz': sfx_buzz, 'buzz1': lambda: sfx_buzz(1), 'tick': sfx_tick, 'purr': sfx_purr}
SFX_GAIN_DB = {'click': -10, 'typing': -16, 'whoosh': -18, 'ding': -14, 'chime': -12, 'toggle': -8,
               'sad_trombone': -7, 'crickets': -16, 'buzz': -16, 'buzz1': -14, 'tick': -14, 'purr': -10}
ROOM_TONE_DB = -46


def sfx_audio(entry):
    """entry is 'name' or 'name@seconds' (for sounds with a length, like the tick)."""
    name, _, secs = entry.partition('@')
    snd = SFX[name](float(secs)) if secs else SFX[name]()
    return snd * (10 ** (SFX_GAIN_DB[name] / 20))


# ------------------------------------------------------------------ signature music (made in code)

MUSIC_BPM = 112
MUSIC_DB = -33          # loop level before ducking (voices sit around -20)
MUSIC_DUCK_DB = -7      # extra dip while someone is speaking
MUSIC_SFX_DUCK_DB = -14 # near-mute while a sound effect plays, so the two never blur together


def _marimba(freq, dur, vel=1.0):
    n = int(dur * SR)
    t = np.arange(n) / SR
    x = (np.sin(2 * np.pi * freq * t) * np.exp(-t / 0.35)
         + 0.35 * np.sin(2 * np.pi * freq * 3.93 * t) * np.exp(-t / 0.06)
         + 0.12 * np.sin(2 * np.pi * freq * 9.2 * t) * np.exp(-t / 0.02))
    x *= np.minimum(1, t / 0.003)
    return (vel * x).astype(np.float32)


def _pizz_bass(freq, dur, vel=1.0):
    n = int(dur * SR)
    t = np.arange(n) / SR
    x = np.sin(2 * np.pi * freq * t) + 0.3 * np.sin(2 * np.pi * 2 * freq * t) * np.exp(-t / 0.08)
    x *= np.minimum(1, t / 0.004) * np.exp(-t / 0.22)
    return (vel * x).astype(np.float32)


def _shaker(dur, vel=1.0):
    n = int(dur * SR)
    t = np.arange(n) / SR
    x = np.diff(_rng.standard_normal(n + 1)).astype(np.float32)
    return (vel * 0.25 * x * np.exp(-t / 0.025)).astype(np.float32)


def music_loop(seconds):
    """A light, bouncy I-vi-IV-V marimba loop in C major with pizzicato bass and a soft shaker.
    Wordless and quiet by design: it sits under the voices and stops at the punchline."""
    beat = 60.0 / MUSIC_BPM
    hz = lambda m: 440.0 * 2 ** ((m - 69) / 12.0)
    chords = [(60, 64, 67), (57, 60, 64), (53, 57, 60), (55, 59, 62)]   # C, Am, F, G
    bass = [48, 45, 41, 43]
    # bar-long melody shapes (in chord-tone indexes, 8 eighth notes; None = rest)
    shapes = [[0, 2, 1, 2, None, 2, 1, 0], [2, None, 1, 2, 0, None, 2, 1]]
    bar = 4 * beat
    total_bars = int(np.ceil(seconds / bar)) + 1
    out = np.zeros(int((total_bars * bar + 1) * SR), np.float32)
    for b in range(total_bars):
        ci = b % 4
        t0 = b * bar
        chord = chords[ci]
        for k in (0, 2):                                     # bass on beats 1 and 3
            note = bass[ci] + (7 if k == 2 else 0)
            x = _pizz_bass(hz(note), beat * 0.9, 0.9)
            i = int((t0 + k * beat) * SR)
            out[i:i + len(x)] += x
        shape = shapes[(b // 4) % 2]
        for e, idx in enumerate(shape):                       # marimba eighth notes, an octave up
            if idx is None:
                continue
            note = chord[idx] + 12
            vel = 0.55 if e % 2 else 0.75
            x = _marimba(hz(note), beat * 0.9, vel)
            i = int((t0 + e * beat / 2) * SR)
            out[i:i + len(x)] += x
        for e in range(8):                                    # soft shaker on the off-beats
            if e % 2:
                x = _shaker(0.08, 0.6)
                i = int((t0 + e * beat / 2) * SR)
                out[i:i + len(x)] += x
    out = out[:int(seconds * SR)]
    return out / (np.sqrt(np.mean(out ** 2)) + 1e-9) * 10 ** (MUSIC_DB / 20)


# ------------------------------------------------------------------ captions

def clean_dialogue(text):
    return re.sub(r'\s{2,}', ' ', re.sub(r'<[^<>]*>', ' ', text or '')).strip()


def split_phrases(text):
    parts = re.findall(r'[^.!?]+[.!?]*', text)
    return [p.strip() for p in parts if p.strip()]


def wrap(draw, text, font, max_w):
    words, lines, cur = text.split(), [], ''
    for w in words:
        test = (cur + ' ' + w).strip()
        if draw.textlength(test, font=font) <= max_w or not cur:
            cur = test
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def balance(draw, text, font, max_w):
    """Wrap into lines of similar length (looks better than greedy wrapping)."""
    lines = wrap(draw, text, font, max_w)
    if len(lines) == 2:
        words = text.split()
        best = None
        for i in range(1, len(words)):
            a, b = ' '.join(words[:i]), ' '.join(words[i:])
            wa, wb = draw.textlength(a, font=font), draw.textlength(b, font=font)
            if max(wa, wb) <= max_w and (best is None or abs(wa - wb) < best[0]):
                best = (abs(wa - wb), [a, b])
        if best:
            lines = best[1]
    return lines


def render_text_block(text, font_path, size, fill, stroke_fill, stroke_w, box=None, max_w=W - 2 * SAFE_X,
                      line_gap=1.12, box_pad=34):
    """Returns an RGBA numpy image of the text block (optionally on a rounded box)."""
    font = ImageFont.truetype(font_path, size)
    scratch = ImageDraw.Draw(Image.new('RGBA', (10, 10)))
    pad = box_pad if box else 0
    lines = balance(scratch, text, font, max_w - 2 * pad)
    asc, desc = font.getmetrics()
    lh = int((asc + desc) * line_gap)
    tw = int(max(scratch.textlength(l, font=font) for l in lines)) + 2 * stroke_w
    th = lh * len(lines) + 2 * stroke_w
    bw, bh = tw + 2 * pad, th + int(pad * 1.4)
    img = Image.new('RGBA', (bw + 8, bh + 8), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if box:
        d.rounded_rectangle([4, 4, 4 + bw, 4 + bh], radius=28, fill=box)
    y = 4 + int(pad * 0.7) + stroke_w
    for l in lines:
        lw = d.textlength(l, font=font)
        d.text((4 + (bw - lw) / 2, y), l, font=font, fill=fill, stroke_width=stroke_w, stroke_fill=stroke_fill)
        y += lh
    return np.array(img), len(lines)


def fit_two_lines(text, make):
    """Captions never run past two lines: a longer phrase is split (after a comma if one sits near the
    middle, else at the word nearest the middle) and shown as consecutive captions."""
    img, n_lines = make(text)
    words = text.split()
    if len(words) < 2 or n_lines <= 2:
        return [(text, img)]
    best, mid = None, len(text) / 2
    pos = 0
    for i in range(1, len(words)):
        pos += len(words[i - 1]) + 1
        cost = abs(pos - mid) - (8 if words[i - 1].endswith(',') else 0)
        if best is None or cost < best[0]:
            best = (cost, i)
    i = best[1]
    return fit_two_lines(' '.join(words[:i]), make) + fit_two_lines(' '.join(words[i:]), make)


def caption_spoken(text, speaker, fonts, with_lines=False):
    color = SPEAKER_COLORS.get(speaker, (255, 255, 255))
    out = render_text_block(text, fonts['bold'], 70, color + (255,), NAVY + (255,), 9)
    return out if with_lines else out[0]


def caption_inner(text, fonts, with_lines=False):
    out = render_text_block(text, fonts['italic'], 58, (255, 255, 255, 255), NAVY + (255,), 0,
                            box=(28, 37, 64, 215), line_gap=0.95, box_pad=26)
    return out if with_lines else out[0]


def caption_top(text, fonts):
    return render_text_block(text, fonts['bold'], 60, NAVY + (255,), NAVY + (0,), 0,
                             box=(255, 255, 255, 240), line_gap=0.98, box_pad=30)[0]


# ------------------------------------------------------------------ motion

CAPTION_SLOTS = {'low': 0.755, 'middle': 0.755, 'top': 0.33, 'bottom': 0.775,
                 'high': 0.15}     # 'high' only by request, and never in the first or last scene (hook/share card)


def pick_caption_slot(img, note='', box_h=190):
    """Chooses where captions go in a scene: the slot that covers the least detail (faces and
    characters are full of outlines; walls, floors and desks are not). A note containing
    'captions top', 'captions low' or 'captions bottom' overrides it."""
    m = re.search(r'captions?\s+(top|middle|low|bottom|high)', (note or '').lower())
    if m:
        return m.group(1)
    frame = cv2.resize(img, (W, H), interpolation=cv2.INTER_AREA)
    edges = cv2.Canny(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), 60, 160)
    scores = {}
    for name, cy in CAPTION_SLOTS.items():
        y0, y1 = int(cy * H - box_h / 2), int(cy * H + box_h / 2)
        band = edges[y0:y1, SAFE_X:W - SAFE_X]
        if name in ('middle', 'bottom', 'high'):      # 'bottom' and 'high' only by request (close-ups with a face low in frame)
            continue
        bias = {'low': 1.0, 'top': 1.25}[name]
        scores[name] = band.mean() * bias
    return min(scores, key=scores.get)


def ease(t):
    return 0.5 - 0.5 * math.cos(math.pi * min(max(t, 0.0), 1.0))


def motion_params(kind, p):
    """Returns (zoom, dx, dy) for progress p in 0..1. dx, dy are fractions of the frame."""
    e = ease(p)
    if kind == 'zoom in':
        return 1.0 + 0.09 * e, 0.0, 0.0
    if kind == 'zoom out':
        return 1.09 - 0.09 * e, 0.0, 0.0
    if kind == 'pan right':
        return 1.08, -0.03 + 0.06 * e, 0.0
    if kind == 'pan left':
        return 1.08, 0.03 - 0.06 * e, 0.0
    return 1.0 + 0.025 * e, 0.0, 0.0      # still: a very slow push so the frame never freezes


def frame_from(img, zoom, dx, dy, focus=(0.5, 0.45)):
    ih, iw = img.shape[:2]
    s = (W / iw) * zoom
    cx, cy = focus[0] * iw, focus[1] * ih
    # keep the image covering the frame
    tx = W / 2 - s * cx + dx * W
    ty = H * focus[1] - s * cy + dy * H
    tx = min(0, max(W - s * iw, tx))
    ty = min(0, max(H - s * ih, ty))
    M = np.float32([[s, 0, tx], [0, s, ty]])
    return cv2.warpAffine(img, M, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def overlay(frame, rgba, cx, cy=None, top=None, alpha=1.0):
    h, w = rgba.shape[:2]
    x0 = int(cx - w / 2)
    y0 = int(top if top is not None else cy - h / 2)
    x1, y1 = max(0, x0), max(0, y0)
    x2, y2 = min(W, x0 + w), min(H, y0 + h)
    if x2 <= x1 or y2 <= y1:
        return
    src = rgba[y1 - y0:y2 - y0, x1 - x0:x2 - x0]
    a = (src[:, :, 3:4].astype(np.float32) / 255.0) * alpha
    roi = frame[y1:y2, x1:x2].astype(np.float32)
    rgb = src[:, :, 2::-1].astype(np.float32)          # RGBA -> BGR
    frame[y1:y2, x1:x2] = (roi * (1 - a) + rgb * a).astype(np.uint8)


# ------------------------------------------------------------------ timeline

def build_timeline(lines, scenes, video, music=False):
    """Decides when every scene, caption, voice and sound effect happens."""
    t = 0.0
    tl = {'scenes': [], 'captions': [], 'voices': [], 'sfx': []}
    by_scene = {}
    for ln in lines:
        by_scene.setdefault(int(ln['scene']), []).append(ln)
    scene_list = sorted(scenes, key=lambda s: int(s['scene']))

    for si, sc in enumerate(scene_list):
        start = t
        sfx = sfx_for_note(sc.get('sfx', ''))
        lead = 0.15 + (0.2 if any(off == 0.0 for _, off in sfx) else 0.0)
        cur = start + lead
        fade_at = None
        if sc.get('image_alt'):
            fade_at = start + 0.45                       # screen changes, then the caption lands
            cur = max(cur, fade_at + 0.5)
        deferred = []
        for name, off in sfx:
            if off is None:
                at = fade_at if fade_at else start
            elif off == 'after_change':
                if not fade_at:
                    deferred.append(name)            # placed after the scene's spoken lines
                    continue
                at = fade_at + 0.35
            else:
                at = start + off
            tl['sfx'].append((name, at))
        last_voice_end = None

        for ln in sorted(by_scene.get(int(sc['scene']), []), key=lambda l: int(l['line'])):
            if ln.get('audio'):
                x = read_wav(ln['audio'])
                v0, _, _ = voiced_span(x)
                if v0 > 0.3:
                    x = x[int((v0 - 0.3) * SR):]        # a long silent lead-in reads as dead air
                v0, v1, pauses = voiced_span(x)
                tl['voices'].append((cur, x))
                phrases = split_phrases(clean_dialogue(ln['dialogue'])) or [clean_dialogue(ln['dialogue'])]
                # phrase boundaries: proportional to characters, snapped to real pauses in the audio
                total = sum(len(p) for p in phrases)
                bounds, acc = [], 0
                for p in phrases[:-1]:
                    acc += len(p)
                    guess = v0 + (v1 - v0) * acc / total
                    snap = min(pauses, key=lambda q: abs(q - guess)) if pauses else guess
                    bounds.append(snap if abs(snap - guess) < 0.8 else guess)
                edges = [v0 - 0.08] + bounds + [v1 + 0.25]
                for k, p in enumerate(phrases):
                    tl['captions'].append(('spoken', p, ln['speaker'], cur + edges[k], cur + edges[k + 1], si))
                last_voice_end = cur + v1
                cur += len(x) / SR + 0.25
            elif ln.get('inner'):
                text = ln['inner']
                dur = max(1.8, len(text) / 14.0)
                tl['captions'].append(('inner', text, ln['speaker'], cur, cur + dur + 10, si))   # trimmed below
                last_scene = si == len(scene_list) - 1
                if not any(n in ('sad_trombone', 'crickets', 'purr') for n, _ in sfx) and (last_scene or not music):
                    tl['sfx'].append(('tick@%.2f' % (dur + 0.3), cur))
                cur += dur
        for name in deferred:
            tl['sfx'].append((name, (last_voice_end + 0.3) if last_voice_end else start + 0.35))
        hold = 0.35
        is_last = si == len(scene_list) - 1
        end = max(cur + hold, start + 2.0)
        if is_last:
            # end soon after the last sound settles, so the final beat never sits in dead air
            sfx_end = max([at + len(sfx_audio(nm)) / SR for nm, at in tl['sfx'] if at >= start] or [0])
            end = max(cur + 0.8, sfx_end + 0.5)
        tl['scenes'].append({'start': start, 'end': end, 'scene': sc, 'fade_at': fade_at})
        t = end

    total = t
    # inner captions last until the end of their scene
    for i, c in enumerate(tl['captions']):
        if c[0] == 'inner':
            sc_end = next(s['end'] for s in tl['scenes'] if s['start'] <= c[3] < s['end'] + 1e-6)
            tl['captions'][i] = c[:4] + (sc_end, c[5])
    first_end = tl['scenes'][0]['end']
    tl['top'] = [('hook', video.get('hook', ''), 0.0, min(3.2, first_end))]
    if video.get('share'):
        tl['top'].append(('share', video['share'], max(0.0, total - 2.4), total))
    tl['total'] = total
    tl['music'] = music
    return tl


# ------------------------------------------------------------------ render

def mix_audio(tl, path):
    n = int((tl['total'] + 0.3) * SR)
    voice = np.zeros(n, np.float32)
    for at, x in tl['voices']:
        span = voiced_span(x)
        core = x[int(span[0] * SR):int(span[1] * SR)]
        g = 10 ** ((-20.0 - rms_db(core)) / 20) if len(core) else 1.0     # even out line levels
        i = int(at * SR)
        voice[i:i + len(x)] += (x * g)[:n - i]
    fx = np.zeros(n, np.float32)
    for name, at in tl['sfx']:
        s = sfx_audio(name)
        i = int(at * SR)
        fx[i:i + len(s)] += s[:n - i]
    mix = voice + fx + room_tone(n) * (10 ** (ROOM_TONE_DB / 20))
    if tl.get('music'):
        stop = int(tl['scenes'][-1]['start'] * SR)          # cut at the punchline scene: silence makes it land
        m = np.zeros(n, np.float32)
        m[:stop] = music_loop(stop / SR)[:stop]
        fade = int(0.12 * SR)
        m[max(0, stop - fade):stop] *= np.linspace(1, 0, min(fade, stop))
        # duck under speech AND under sound effects, so dings and chimes never blur into the melody
        def presence(track, thresh):
            env = np.abs(track)
            win = int(0.2 * SR)
            env = np.convolve(env, np.ones(win) / win, mode='same')
            return np.clip(env / (env.max() * thresh + 1e-9), 0, 1)
        speaking = presence(voice, 0.08)
        effects = presence(fx, 0.03) if np.any(fx) else np.zeros(n, np.float32)
        # hold each dip a little after the sound ends (no pumping), with a quick release afterwards
        hold = int(0.25 * SR)
        effects = np.lib.stride_tricks.sliding_window_view(
            np.concatenate([np.zeros(hold - 1, np.float32), effects]), hold).max(axis=1)
        dip = np.maximum(speaking * -MUSIC_DUCK_DB, effects * -MUSIC_SFX_DUCK_DB)
        duck = 10 ** (-dip / 20)
        mix = mix + m * duck
    peak = np.max(np.abs(mix)) or 1.0
    mix = mix / max(1.0, peak / 0.89)
    pcm = (np.clip(mix, -1, 1) * 32767).astype(np.int16)
    with wave.open(path, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())


def screen_mask(a, b):
    """Soft mask of where two near-identical images differ (e.g. the laptop screen)."""
    d = cv2.absdiff(a, b).max(axis=2)
    m = (d > 35).astype(np.uint8) * 255
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((25, 25), np.uint8))
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((7, 7), np.uint8))
    m = cv2.GaussianBlur(m, (0, 0), 6)
    return m.astype(np.float32)[:, :, None] / 255.0


def render_video(video, lines, scenes, fonts, out_path, workdir='.', log=print, music=False):
    tl = build_timeline(lines, scenes, video, music)
    log('Timeline: %.1f s' % tl['total'])

    # images loaded once
    for s in tl['scenes']:
        sc = s['scene']
        s['img'] = cv2.imread(sc['image'])
        if s['img'] is None:
            raise FileNotFoundError(sc['image'])
        if sc.get('image_alt'):
            alt = cv2.imread(sc['image_alt'])
            if alt is None or alt.shape != s['img'].shape:
                raise ValueError('Alt image missing or a different size: ' + sc['image_alt'])
            s['alt'] = alt          # shown first; fades into the main image on the masked area
            s['mask'] = screen_mask(alt, s['img'])
        s['slot'] = pick_caption_slot(s['img'], sc.get('sfx', ''))
    log('Caption slots: ' + ', '.join('S%s %s' % (x['scene']['scene'], x['slot']) for x in tl['scenes']))

    # captions drawn once
    cap_imgs = []
    for kind, text, speaker, t0, t1, si in tl['captions']:
        make = ((lambda t: caption_inner(t, fonts, True)) if kind == 'inner'
                else (lambda t: caption_spoken(t, speaker, fonts, True)))
        pieces = fit_two_lines(text, make)
        if kind == 'inner':
            t_show = min(t1 - t0, max(1.8, len(text) / 14.0))     # split thoughts over their reading time
        else:
            t_show = t1 - t0
        total = sum(len(p) for p, _ in pieces)
        a = t0
        for k, (p, img) in enumerate(pieces):
            b = t1 if k == len(pieces) - 1 else a + t_show * len(p) / total
            cap_imgs.append((img, a, b, CAPTION_SLOTS[tl['scenes'][si]['slot']]))
            a = b
    top_imgs = [(caption_top(text, fonts), t0, t1) for _, text, t0, t1 in tl['top'] if text]

    silent = os.path.join(workdir, '_video.mp4')
    audio = os.path.join(workdir, '_audio.wav')
    mix_audio(tl, audio)

    n_frames = int(round(tl['total'] * FPS))
    proc = subprocess.Popen(
        ['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-s', '%dx%d' % (W, H),
         '-r', str(FPS), '-i', '-', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19',
         '-pix_fmt', 'yuv420p', silent], stdin=subprocess.PIPE)
    for f in range(n_frames):
        t = f / FPS
        s = next((x for x in tl['scenes'] if x['start'] <= t < x['end']), tl['scenes'][-1])
        p = (t - s['start']) / max(1e-3, s['end'] - s['start'])
        src = s['img']
        if 'alt' in s:
            a = min(1.0, max(0.0, (t - s['fade_at']) / 0.35))
            if a <= 0:
                src = s['alt']
            elif a < 1:
                k = s['mask'] * ease(a)
                src = (s['alt'].astype(np.float32) * (1 - k) + s['img'].astype(np.float32) * k).astype(np.uint8)
        z, dx, dy = motion_params(s['scene'].get('motion', 'still'), p)
        frame = frame_from(src, z, dx, dy)
        for img, t0, t1, cy in cap_imgs:
            if t0 <= t < t1:
                fade = min(1.0, (t - t0) / 0.1)
                overlay(frame, img, W / 2, cy=int(cy * H), alpha=fade)
        for img, t0, t1 in top_imgs:
            if t0 <= t < t1:
                fade_in = 1.0 if t0 <= 0 else (t - t0) / 0.12     # the hook is fully visible on frame 1
                fade = min(1.0, fade_in, (t1 - t) / 0.12 + 1e-3)
                overlay(frame, img, W / 2, top=HOOK_TOP_Y, alpha=max(0.0, fade))
        proc.stdin.write(frame.tobytes())
    proc.stdin.close()
    if proc.wait() != 0:
        raise RuntimeError('ffmpeg video encode failed')

    # Raise the mix to -14 LUFS with a limiter catching peaks at -2 dB (true peak stays near -1 dB). Limiting lowers loudness a
    # little, so measure the result and correct the gain (up to 4 passes).
    def loudness(path):
        out = subprocess.run(['ffmpeg', '-hide_banner', '-nostats', '-i', path, '-af', 'ebur128', '-f', 'null', '-'],
                             capture_output=True, text=True).stderr
        vals = re.findall(r'I:\s+(-?[\d.]+) LUFS', out)
        return float(vals[-1]) if vals else -14.0
    leveled = os.path.join(workdir, '_audio_leveled.wav')
    gain = -14.0 - loudness(audio)
    for _ in range(4):
        subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', audio, '-af',
                        'volume=%.2fdB,alimiter=limit=0.79:attack=1:release=50:level=false' % gain,
                        '-ar', str(SR), leveled], check=True)
        miss = -14.0 - loudness(leveled)
        log('Loudness pass: gain %+.2f dB, off by %+.2f LU' % (gain, miss))
        if abs(miss) < 0.3:
            break
        gain += miss
    norm = 'anull'
    audio_in = leveled
    subprocess.run(
        ['ffmpeg', '-y', '-loglevel', 'error', '-i', silent, '-i', audio_in,
         '-af', norm, '-ar', str(SR),
         '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', out_path],
        check=True)
    os.remove(silent)
    os.remove(audio)
    os.remove(leveled)
    log('Saved %s (%.1f s)' % (out_path, tl['total']))
    return tl
