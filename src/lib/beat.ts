// Shared beat engine for lyric styles.
//
// BeatTracker finds kicks (from the native beat counter if there is one,
// otherwise from sharp rises in the bass level), learns the tempo, and keeps
// a "punch" value that jumps to 1 on a kick and settles back to 0.
//
// WordStepper walks through the song's words one at a time and lands each
// change on the nearest beat or half-beat when one is close to the word's
// estimated start, so the lyrics move with the music even though LRCLIB only
// times whole lines. Seeks and song changes jump straight to the right word.
//
// Both are plain objects updated from a style's own animation frame: no React
// state, no allocations per frame.

/** A word change may move this much earlier or later to land on a beat or half-beat (seconds). */
export const SNAP_EARLY = 0.1;
export const SNAP_LATE = 0.14;
/** Every word stays put at least this long (ms) so quick words still land. */
export const MIN_HOLD_MS = 130;
/** Behind by more than two words, but by less than this (s): still following, not a seek. */
const CATCH_UP_S = 1;

export class BeatTracker {
  /** performance.now() of the last kick. */
  lastBeatAt = -1e9;
  /** Learned time between kicks (ms), 0 while unknown. */
  period = 0;
  /** 1 on a kick, settling back to 0. */
  punch = 0;
  private avg = 0;
  private peak = 0;
  private armed = true;
  private count = -1;
  private gaps: number[] = [];
  private decay: number;

  /** `decay`: how fast the punch settles, per second. */
  constructor(decay = 9) {
    this.decay = decay;
  }

  /** Call once per frame. Returns true on the frame a kick lands. */
  update(now: number, dt: number, getPulse?: () => number, getBeatCount?: () => number): boolean {
    let beat = false;
    if (getBeatCount) {
      const c = getBeatCount();
      if (this.count >= 0 && c !== this.count) beat = true;
      this.count = c;
    } else if (getPulse) {
      // A kick is a sharp rise well above the running level, scaled to how loud
      // the bass has been lately, so it works at any volume.
      const p = Math.min(1, Math.max(0, getPulse()));
      this.avg += (p - this.avg) * (1 - Math.exp(-dt * 3));
      this.peak = Math.max(p, this.peak * Math.exp(-dt * 0.5));
      const swing = this.peak - this.avg;
      if (this.armed && p - this.avg > Math.max(0.06, 0.4 * swing) && now - this.lastBeatAt > 180) {
        beat = true;
        this.armed = false;
      }
      if (p < this.avg + 0.2 * swing) this.armed = true;
    }
    if (beat) {
      const gap = now - this.lastBeatAt;
      if (gap > 220 && gap < 1300) {
        this.gaps.push(gap);
        if (this.gaps.length > 8) this.gaps.shift();
        const sorted = [...this.gaps].sort((a, b) => a - b);
        this.period = this.gaps.length >= 3 ? sorted[sorted.length >> 1] : 0;
      }
      this.lastBeatAt = now;
      this.punch = 1;
    }
    // Music with no pulse for a while: forget the tempo.
    if (now - this.lastBeatAt > 1500) {
      this.period = 0;
      this.gaps.length = 0;
    }
    this.punch *= Math.exp(-dt * this.decay);
    if (this.punch < 0.005) this.punch = 0;
    return beat;
  }
}

export interface StepWord {
  /** Estimated start in song seconds. */
  start: number;
}

/** Index of the last word that has started by `t`, or -1. */
export function wordAt(words: StepWord[], t: number): number {
  let lo = 0;
  let hi = words.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid].start <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

export class WordStepper {
  /** Current word index (0 before the first word starts). */
  k = 0;
  /** performance.now() of the last step, -1 if the last change was a jump. */
  stepAt = -1;
  /** Song time when the current word started showing. */
  shownAt = 0;
  private fresh = true;

  /** Call when the song (or its lyrics) changes. */
  reset() {
    this.fresh = true;
  }

  /**
   * Call once per frame after BeatTracker.update. Returns "jump" after a seek or
   * song change, "step" when moving on to the next word, or null.
   */
  update(now: number, t: number, words: StepWord[], beats: BeatTracker, beatNow: boolean): "jump" | "step" | null {
    if (!words.length) return null;
    const due = Math.max(0, wordAt(words, t));
    // Fell behind in very fast lyrics (each word is held a moment): catch up. Only a word that was
    // due long ago means a seek.
    if (!this.fresh && due > this.k + 2 && t - words[this.k + 1].start < CATCH_UP_S) {
      this.k = due;
      this.stepAt = now;
      this.shownAt = t;
      return "step";
    }
    if (this.fresh || due > this.k + 2 || due < this.k - 1) {
      this.fresh = false;
      this.k = due;
      this.stepAt = -1;
      this.shownAt = words[due].start;
      return "jump";
    }
    if (this.k + 1 >= words.length) return null;
    if (this.stepAt >= 0 && now - this.stepAt < MIN_HOLD_MS) return null;

    // When the next word is due, on this page's clock.
    const nextAt = now + (words[this.k + 1].start - t) * 1000;
    let go = now >= nextAt;
    if (beats.period > 0) {
      // The beat or half-beat nearest to when the word is due, if close enough;
      // a kick heard just before that also counts.
      const half = beats.period / 2;
      const grid = beats.lastBeatAt + Math.round((nextAt - beats.lastBeatAt) / half) * half;
      const shift = grid - nextAt;
      const target = shift >= -SNAP_EARLY * 1000 && shift <= SNAP_LATE * 1000 ? grid : nextAt;
      go = now >= target || (beatNow && now >= nextAt - SNAP_EARLY * 1000 && target - now < 70);
    }
    if (!go) return null;
    this.k += 1;
    this.stepAt = now;
    this.shownAt = t;
    return "step";
  }
}

/**
 * Live bass level (0..1), kick flash (0..1), and rotation angle (deg), updated by the frame scheduler.
 * `kicks` counts every kick the native beat detector reports (Depth lands its words on them).
 */
export const beat = { level: 0, flash: 0, angle: 0, kicks: 0 };
