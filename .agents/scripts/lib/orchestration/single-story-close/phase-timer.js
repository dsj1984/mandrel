import { Logger } from '../../Logger.js';

const progress = Logger.createProgress('single-story-close', { stderr: true });

/**
 * Wall-clock seconds per named phase; each transition logs the phase it ends.
 *
 * @param {() => number} [nowMs]
 */
export function createPhaseTimer(nowMs = Date.now) {
  const durations = {};
  let current = null;
  let since = 0;
  const end = () => {
    if (current === null) return;
    const seconds = Math.round(Math.max(0, nowMs() - since) / 100) / 10;
    durations[current] = (durations[current] ?? 0) + seconds;
    progress('TIMING', `⏱  ${current}: ${seconds}s`);
    current = null;
  };
  return {
    enter(phase) {
      end();
      if (phase === 'init') return;
      current = phase;
      since = nowMs();
    },
    finish() {
      end();
      return Object.keys(durations).length > 0 ? { ...durations } : null;
    },
    stamp(terminal) {
      const phaseDurations = this.finish();
      if (phaseDurations) terminal.phaseDurations = phaseDurations;
    },
  };
}
