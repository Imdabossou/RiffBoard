// The play session: chart loading, Web Audio playback, the song clock, the
// microphone, and the frame loop that drives the wasm game.
//
// Smoothness rules (see AGENTS.md "Smoothness rules"):
// - song time comes from the audio output clock, interpolated per frame;
// - the frame loop allocates nothing and touches no DOM;
// - everything on screen during play is drawn by the game into one canvas.

import init, { Game } from './pkg/riffboard_game.js';

let wasmReady = null;
export function loadWasm() {
  wasmReady ||= init({ module_or_path: new URL('./pkg/riffboard_game_bg.wasm', import.meta.url) });
  return wasmReady;
}

/** Fetches one arrangement's chart (JSON text, parsed by the game). */
export async function fetchChart(filename, arrangement) {
  const path = filename.split('/').map(encodeURIComponent).join('/');
  const r = await fetch(`/api/chart/${path}?arrangement=${encodeURIComponent(arrangement)}`);
  if (!r.ok) {
    let msg = 'Could not load the chart';
    try { msg = (await r.json()).error || msg; } catch { /* not JSON */ }
    throw new Error(msg);
  }
  // Composed accents ("é" as one character), which is what the game can draw.
  return (await r.text()).normalize('NFC');
}

/**
 * Song clock: maps the audio output clock to song seconds and smooths it per
 * frame, so the highway moves evenly even though the audio clock itself
 * advances in render-quantum steps.
 */
class Clock {
  constructor(ctx) {
    this.ctx = ctx;
    this.start = 0; // ctx time at which song time 0 is rendered
    this.shown = 0;
    this.lastPerf = 0;
    this.running = false;
    this.pausedAt = 0;
  }

  /** Song time being heard right now (unsmoothed). */
  raw(perfNow) {
    const ctx = this.ctx;
    const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
    let heard;
    if (ts && ts.performanceTime > 0 && ts.contextTime > 0) {
      heard = ts.contextTime + (perfNow - ts.performanceTime) / 1000;
    } else {
      heard = ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
    }
    // Nobody hears what isn't rendered yet: while the audio is held up (still
    // starting, or a phone call took it), the song waits with it.
    return Math.min(heard, ctx.currentTime + 0.05) - this.start;
  }

  /** Smoothed song time for drawing at `perfNow` (rAF timestamp). */
  now(perfNow) {
    if (!this.running) return this.pausedAt;
    const raw = this.raw(perfNow);
    const dt = this.lastPerf ? (perfNow - this.lastPerf) / 1000 : 0;
    this.lastPerf = perfNow;
    const pred = this.shown + dt;
    const err = raw - pred;
    // Snap on big jumps (start, seek, audio glitch), otherwise slew gently.
    this.shown = Math.abs(err) > 0.05 ? raw : pred + err * 0.08;
    return this.shown;
  }
}

export class Session {
  /**
   * @param {HTMLCanvasElement} canvas
   * Create it in a click handler: phones only let audio start from one.
   * @param {object} opts {speed, lowStringBottom, sensitivity, visualOffsetMs, micOffsetMs, quality, micDeviceId}
   */
  constructor(canvas, opts) {
    this.canvas = canvas;
    this.opts = opts;
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx.resume().catch(() => {});
    this.ctx.onstatechange = () => { if (this.ctx.state !== 'running' && this.clock.running) this.onInterrupt?.(); };
    this.clock = new Clock(this.ctx);
    this.dead = false;
    this.micLost = false;
    this.game = null;
    this.buffers = [];
    this.sources = [];
    this.raf = 0;
    this.ended = false;
    this.onEnd = null;
    this.onInterrupt = null;
    this.mic = null;
    this.cssW = canvas.clientWidth || 1;
    this.cssH = canvas.clientHeight || 1;
    this.dpr = 1;
    this.endT = 0;
    this.leadIn = 3;
    this.loop = this.loop.bind(this);
    this.ro = new ResizeObserver(([e]) => {
      this.cssW = e.contentRect.width || 1;
      this.cssH = e.contentRect.height || 1;
    });
    this.ro.observe(canvas);
    this.updateDpr();
    // The browser may take the graphics away (a phone short of memory, a
    // driver reset) and give them back later.
    this.onLost = (e) => { e.preventDefault(); this.onInterrupt?.(); };
    this.onRestored = () => {
      if (!this.game) return;
      this.game.restore_graphics();
      if (this.backdrop) this.game.set_backdrop(this.backdrop);
    };
    canvas.addEventListener('webglcontextlost', this.onLost);
    canvas.addEventListener('webglcontextrestored', this.onRestored);
  }

  /** Stops work that outlived the session (the player left while loading). */
  check() { if (this.dead) throw new Error('Cancelled'); }

  updateDpr() {
    const d = window.devicePixelRatio || 1;
    const q = this.opts.quality;
    this.dpr = q === 'fast' ? 1 : q === 'sharp' ? Math.min(d, 3) : Math.min(d, 2);
  }

  /** Loads wasm, chart and audio. `onStage(text)` reports progress. */
  async load(filename, arrangement, onStage) {
    onStage('Starting the game');
    await loadWasm();
    this.check();
    this.game = new Game(this.canvas);
    onStage('Loading the chart');
    const chart = await fetchChart(filename, arrangement);
    this.check();
    this.info = JSON.parse(this.game.load(chart));
    this.game.set_speed(this.opts.speed);
    this.game.set_low_string_bottom(!!this.opts.lowStringBottom);
    this.game.set_lefty(!!this.opts.lefty);
    if (this.opts.accent) this.game.set_accent(...this.opts.accent, ...this.opts.accent2);
    this.game.set_sensitivity(this.opts.sensitivity);

    if (this.opts.backdropUrl) {
      try {
        const img = new Image();
        img.src = this.opts.backdropUrl;
        await img.decode();
        this.game?.set_backdrop(img);
        this.backdrop = img;
      } catch { /* no backdrop: plain dark stage */ }
    }
    this.check();

    let stems = this.info.stems.filter((s) => s.default);
    if (!stems.length && this.info.stems.length) stems = [this.info.stems[0]];
    const urls = stems.length ? stems.map((s) => s.url) : (this.info.audio_url ? [this.info.audio_url] : []);
    if (!urls.length) throw new Error('This song has no audio');
    onStage('Loading the audio');
    this.buffers = await Promise.all(urls.map(async (u) => {
      const r = await fetch(u);
      if (!r.ok) throw new Error('Could not load the audio');
      return this.ctx.decodeAudioData(await r.arrayBuffer());
    }));
    this.check();
    const audioEnd = Math.max(...this.buffers.map((b) => b.duration));
    this.endT = Math.max(this.info.last_event + 1.5, Math.min(audioEnd, (this.info.duration || audioEnd) + 0.5));
    this.leadIn = this.info.first_event < 3 ? 3 - Math.max(0, this.info.first_event) + 0.5 : 1;
    this.master = this.ctx.createGain();
    this.master.connect(this.ctx.destination);
  }

  /** Asks for the microphone and starts judging. Throws if refused. */
  async enableMic() {
    // Both channels: on an interface the instrument may be in either socket.
    const plain = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } };
    const id = this.opts.micDeviceId;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: id ? { ...plain, deviceId: { exact: id } } : plain });
    } catch (e) {
      // The chosen microphone is unplugged: use the default one.
      if (!id || !['OverconstrainedError', 'NotFoundError'].includes(e.name)) throw e;
      stream = await navigator.mediaDevices.getUserMedia({ audio: plain });
    }
    try {
      this.check();
      await this.ctx.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url));
      this.check();
      this.connectMic(stream);
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop()); // never leave it listening
      throw e;
    }
  }

  connectMic(stream) {
    const src = this.ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(this.ctx, 'riffboard-mic', { numberOfInputs: 1, numberOfOutputs: 0 });
    src.connect(node);
    const track = stream.getAudioTracks()[0];
    track.onended = () => { this.micLost = true; this.onInterrupt?.(); };
    const inLat = (track.getSettings && track.getSettings().latency) || 0.01;
    const shift = inLat + (this.opts.micOffsetMs || 0) / 1000;
    // Mic samples are stamped with the render clock; what the player heard
    // (and played along to) was rendered `outLat` earlier, and the sound
    // reaches the worklet `inLat` after it was played. Browsers only know the
    // output latency once sound is playing, so keep following it, smoothly.
    let outLat = this.ctx.outputLatency || this.ctx.baseLatency || 0;
    node.port.onmessage = (e) => {
      const { buf, t } = e.data;
      if (this.clock.running) {
        outLat += ((this.ctx.outputLatency || this.ctx.baseLatency || 0) - outLat) * 0.05;
        this.game.mic(buf, t - this.clock.start - outLat - shift);
      }
      node.port.postMessage(buf, [buf.buffer]);
    };
    this.game.enable_mic(this.ctx.sampleRate);
    this.mic = { stream, node, src };
  }

  /** Starts (or resumes) playback at song time `from`. */
  play(from) {
    const ctx = this.ctx;
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    this.stopSources();
    const at = ctx.currentTime + 0.08;
    const start = at - from; // ctx time of song time 0
    this.clock.start = start;
    this.clock.running = true;
    this.clock.lastPerf = 0;
    this.clock.shown = from;
    for (const b of this.buffers) {
      const s = ctx.createBufferSource();
      s.buffer = b;
      s.connect(this.master);
      if (from >= 0) s.start(at, from);
      else s.start(start, 0);
      this.sources.push(s);
    }
    if (!this.raf) this.raf = requestAnimationFrame(this.loop);
  }

  stopSources() {
    for (const s of this.sources) { try { s.stop(); } catch { /* already stopped */ } s.disconnect(); }
    this.sources = [];
  }

  pause() {
    if (!this.clock.running) return;
    this.clock.pausedAt = this.clock.raw(performance.now());
    this.clock.running = false;
    this.stopSources();
  }

  get paused() { return !this.clock.running; }

  time() { return this.clock.running ? this.clock.raw(performance.now()) : this.clock.pausedAt; }

  /** Practice: jump to song time `t` (keeps paused state). */
  seek(t) {
    t = Math.max(-this.leadIn, Math.min(t, this.endT));
    this.game.seek(t);
    if (this.clock.running) this.play(t);
    else this.clock.pausedAt = t;
  }

  loop(perfNow) {
    this.raf = requestAnimationFrame(this.loop);
    const t = this.clock.now(perfNow) + (this.opts.visualOffsetMs || 0) / 1000;
    this.game.frame(t, this.cssW, this.cssH, this.dpr);
    if (!this.ended && this.clock.running && t >= this.endT) {
      this.ended = true;
      this.pause();
      this.game.finish();
      this.onEnd?.();
    }
  }

  tally() {
    const [hits, misses, streak, best, score, accuracy] = this.game.tally();
    return { hits, misses, streak, best_streak: best, score, accuracy };
  }

  destroy() {
    this.dead = true;
    this.clock.running = false;
    this.ctx.onstatechange = null;
    this.canvas.removeEventListener('webglcontextlost', this.onLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored);
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.stopSources();
    this.ro.disconnect();
    if (this.mic) {
      this.mic.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
      this.mic.node.port.onmessage = null;
      this.mic.src.disconnect();
    }
    this.ctx.close().catch(() => {});
    this.game?.free();
    this.game = null;
  }
}
