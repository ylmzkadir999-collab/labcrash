// ═══════════════════════════════════════════════════════════════
// LabCrash Web — AudioEngine
// Web Audio API — no external files needed
// ═══════════════════════════════════════════════════════════════

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private enabled = true;

  init() {
    if (this.ctx || typeof window === "undefined") return;
    try {
      this.ctx    = new (window.AudioContext || (window as any).webkitAudioContext)();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.3;
      this.master.connect(this.ctx.destination);
      this.startAmbience();
    } catch { this.enabled = false; }
  }

  private startAmbience() {
    if (!this.ctx || !this.master) return;
    [55, 110].forEach((freq, i) => {
      const osc  = this.ctx!.createOscillator();
      const gain = this.ctx!.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.value = 0.015 - i * 0.005;
      osc.connect(gain);
      gain.connect(this.master!);
      osc.start();
    });
  }

  private get ok() { return this.ctx && this.master && this.enabled; }

  bubble() {
    if (!this.ok) return;
    const t   = this.ctx!.currentTime;
    const osc = this.ctx!.createOscillator();
    const g   = this.ctx!.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(600 + Math.random() * 400, t);
    osc.frequency.exponentialRampToValueAtTime(200, t + 0.12);
    g.gain.setValueAtTime(0.12, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    osc.connect(g); g.connect(this.master!);
    osc.start(t); osc.stop(t + 0.12);
  }

  drop() {
    if (!this.ok) return;
    const t   = this.ctx!.currentTime;
    const osc = this.ctx!.createOscillator();
    const g   = this.ctx!.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(500, t);
    osc.frequency.exponentialRampToValueAtTime(250, t + 0.08);
    g.gain.setValueAtTime(0.25, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
    osc.connect(g); g.connect(this.master!);
    osc.start(t); osc.stop(t + 0.08);
  }

  success() {
    if (!this.ok) return;
    const t = this.ctx!.currentTime;
    [523, 659, 784, 1047].forEach((freq, i) => {
      const osc = this.ctx!.createOscillator();
      const g   = this.ctx!.createGain();
      osc.type = "triangle";
      osc.frequency.value = freq;
      const s = t + i * 0.07;
      g.gain.setValueAtTime(0, s);
      g.gain.linearRampToValueAtTime(0.18, s + 0.02);
      g.gain.exponentialRampToValueAtTime(0.001, s + 0.25);
      osc.connect(g); g.connect(this.master!);
      osc.start(s); osc.stop(s + 0.25);
    });
  }

  explosion() {
    if (!this.ok) return;
    const t      = this.ctx!.currentTime;
    const frames = this.ctx!.sampleRate * 0.6;
    const buf    = this.ctx!.createBuffer(1, frames, this.ctx!.sampleRate);
    const data   = buf.getChannelData(0);
    for (let i = 0; i < frames; i++)
      data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / frames, 1.8);
    const src    = this.ctx!.createBufferSource();
    const filter = this.ctx!.createBiquadFilter();
    const g      = this.ctx!.createGain();
    filter.type = "lowpass"; filter.frequency.value = 400;
    g.gain.setValueAtTime(1.8, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.6);
    src.buffer = buf;
    src.connect(filter); filter.connect(g); g.connect(this.master!);
    src.start(t);
  }

  crack() {
    if (!this.ok) return;
    const t      = this.ctx!.currentTime;
    const frames = this.ctx!.sampleRate * 0.15;
    const buf    = this.ctx!.createBuffer(1, frames, this.ctx!.sampleRate);
    const data   = buf.getChannelData(0);
    for (let i = 0; i < frames; i++)
      data[i] = (Math.random() * 2 - 1) * (i < frames * 0.08 ? 1 : 0.05);
    const src = this.ctx!.createBufferSource();
    const g   = this.ctx!.createGain();
    src.buffer = buf; g.gain.value = 0.9;
    src.connect(g); g.connect(this.master!);
    src.start(t);
  }

  setEnabled(v: boolean) {
    this.enabled = v;
    if (this.master) this.master.gain.value = v ? 0.3 : 0;
  }
}
