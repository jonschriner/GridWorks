import type { AutomationEngine } from './engine.js';

/** Plain-timer scheduler for date triggers; ticks never overlap. Returns a stop function. */
export function startAutomationScheduler(engine: AutomationEngine, tickSeconds: number): () => void {
  if (tickSeconds <= 0) return () => undefined;
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void engine.tick().finally(() => {
      busy = false;
    });
  }, tickSeconds * 1000);
  timer.unref();
  void engine.tick();
  return () => clearInterval(timer);
}
