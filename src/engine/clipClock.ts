interface Playback {
  startSeqTime: number;
  clipOffset: number;
  stopClipTime: number;
  playbackSpeed: number;
  loop: boolean;
  force30Fps: boolean;
  actorEventDuration?: number;
}

// Authored stopTime is a clip-local limit. The current pose holds until the
// next event on this rig. Other rigs have independent clocks.
export function clipTime(state: Playback, now: number, length: number) {
  const start = Math.max(0, state.clipOffset);
  const end = state.stopClipTime > start ? state.stopClipTime : Infinity;
  let elapsed = Math.max(0, now - state.startSeqTime) * state.playbackSpeed;
  if (state.actorEventDuration !== undefined) {
    // USFGOChrPlayAnimEvent.ProcessEvent quantizes BattleFBXComponent's
    // local clock after adding the offset. Unity uses floats even for the
    // division, which matters at the end of 406000's opening attack.
    if (!state.loop) elapsed = Math.min(elapsed, state.actorEventDuration);
    let local = Math.fround(start + Math.fround(elapsed));
    if (state.loop && length > 0) local = Math.fround(local % length);
    const tick = Math.trunc(Math.fround(local / Math.fround(1 / 30)));
    return Math.min(Math.fround(tick / 30), length);
  }
  if (state.force30Fps) elapsed = Math.floor(elapsed * 30 + 1e-5) / 30;
  const time = Math.min(start + elapsed, end);
  return state.loop && length > 0 ? time % length : Math.min(time, length);
}
