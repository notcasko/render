import type { ParsedSequenceData } from './npTypes';

export interface NpPlayback {
  fps?: 30 | 60;
  speed?: 1 | 2;
  start?: number;
  end?: number;
}

export interface ClipShot {
  root: string;
  clip: string;
  from: number;
  until: number;
  offset: number;
  rate: number;
}

export interface SequenceTiming {
  shots?: ClipShot[];
  duration: number;
  supports60: boolean;
  changes: { time: number; speed: number }[];
}

// USFGOTimeScaleEditEvent saves and replaces Time.timeScale on FireEvent
// and restores the saved value on EndEvent, only in accelerated playback.
export function sequenceTiming(sequence: ParsedSequenceData, supports60: boolean): SequenceTiming {
  const edges = [];
  for (const { event } of sequence.allEvents) {
    if (event.type !== 'USFGOTimeScaleEditEvent') continue;
    const speed = Number(event.fields.targetTimeScale);
    if (!Number.isFinite(speed) || speed <= 0) continue;
    const edit = { speed, saved: 2 };
    edges.push({ time: event.firetime, edit, restore: false });
    if (event.duration > 0) edges.push({ time: event.firetime + event.duration, edit, restore: true });
  }
  let speed = 2;
  const changes = edges.sort((a, b) => a.time - b.time).map(({ time, edit, restore }) => {
    if (!restore) edit.saved = speed;
    speed = restore ? edit.saved : edit.speed;
    return { time, speed };
  });
  return { duration: Math.max(0.1, sequence.duration), supports60, changes };
}

// Inclusive source frames stay fixed when the playback speed changes.
export function planSequence(timing: SequenceTiming, options: NpPlayback = {}, overrideFps?: number) {
  const fps = Math.max(12, Math.min(timing.supports60 ? 60 : 30, overrideFps ?? options.fps ?? 30));
  const sourceCount = Math.max(1, Math.round(timing.duration * fps));
  const step = timing.duration / sourceCount;
  const clamp = (n: number) => Math.min(sourceCount - 1, Math.max(0, Math.trunc(n)));
  const start = clamp(options.start ?? 0);
  const end = Math.max(start, clamp(options.end ?? sourceCount - 1));
  const speed = options.speed ?? 1;
  let rate: number = speed;
  let source = start * step;
  const until = (end + 1) * step;
  let duration = 0;
  const spans: { source: number; rate: number; at: number }[] = [];
  for (const change of speed === 2 ? timing.changes : []) {
    if (change.time >= until) break;
    if (change.time > source) {
      spans.push({ source, rate, at: duration });
      duration += (change.time - source) / rate;
      source = change.time;
    }
    rate = change.speed;
  }
  spans.push({ source, rate, at: duration });
  duration += (until - source) / rate;
  const count = Math.max(1, Math.ceil(duration / step - 1e-5));
  const timeAt = (index: number) => {
    if (speed === 1) return (start + index) * step;
    const elapsed = index * step;
    let i = spans.length - 1;
    while (i > 0 && spans[i].at > elapsed) i--;
    const span = spans[i];
    return span.source + (elapsed - span.at) * span.rate;
  };
  const frameAt = (index: number) => Math.min(end, Math.floor(timeAt(index) / step + 1e-6));
  return { fps, sourceCount, step, start, end, speed, count, duration, timeAt, frameAt };
}

// Convert the half-open event interval to the same inclusive source indices
// that the sequence renderer samples. Trim only the request, never the pose.
export function shotFrames(shot: ClipShot, plan: ReturnType<typeof planSequence>,
    range?: { start: number; end: number; sampleRate: number }) {
  let { from, until } = shot;
  if (range) {
    const localTime = (frame: number) => shot.from + (frame / range.sampleRate - shot.offset) / shot.rate;
    from = Math.max(from, localTime(range.start));
    until = Math.min(until, localTime(range.end + 1));
  }
  const first = (t: number) => Math.ceil((t - 1e-5) / plan.step);
  const start = Math.max(0, first(from));
  const end = Math.min(plan.sourceCount, first(until)) - 1;
  return end < start ? null : { start, end };
}
