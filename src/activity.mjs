// One live status line while something long runs: what, for how long, and the model's latest step.
import { c, duration } from './util.mjs';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export class Activity {
  constructor(out = process.stdout) {
    this.out = out;
    this.tty = Boolean(out.isTTY);
    this.timer = null;
  }

  start(label) {
    this.stop();
    this.label = label;
    this.detail = '';
    this.t0 = Date.now();
    this.steps = 0;
    this.frame = 0;
    if (this.tty) {
      this.timer = setInterval(() => this.draw(), 120);
      this.timer.unref();
    } else {
      this.out.write(`  ${label}…\n`);
    }
  }

  update(detail) {
    this.detail = detail;
    this.steps++;
    if (!this.tty && this.steps % 10 === 1) this.out.write(c.dim(`    ${detail}\n`));
  }

  /** Print a line above the status line without breaking it. */
  note(text) {
    if (this.tty && this.timer) this.out.write('\r\x1b[2K');
    this.out.write(`  ${text}\n`);
  }

  draw() {
    const width = (this.out.columns || 100) - 4;
    const spin = FRAMES[this.frame++ % FRAMES.length];
    const meta = `${duration(Date.now() - this.t0)}${this.steps ? ` · ${this.steps} steps` : ''}`;
    let line = `  ${c.cyan(spin)} ${this.label} ${c.dim(meta)}`;
    const visible = this.label.length + meta.length + 6;
    if (this.detail && visible + 3 < width) line += c.dim(` · ${this.detail.slice(0, width - visible - 3)}`);
    this.out.write('\r\x1b[2K' + line);
  }

  stop(final) {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.out.write('\r\x1b[2K');
    }
    if (final) this.out.write(`  ${final}\n`);
  }
}
