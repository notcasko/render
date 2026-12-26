import { patchBlob, type AnimationSource } from './animEncoder';

// Hold the render loop on its current preview without cancelling the encoder.
export class RenderPause {
  private resume?: () => void;
  waiting?: Promise<void>;

  set(paused: boolean) {
    if (paused && !this.waiting) {
      this.waiting = new Promise(resolve => { this.resume = resolve; });
    } else if (!paused) {
      this.resume?.();
      this.resume = undefined;
      this.waiting = undefined;
    }
  }
}

// Dirty rectangles depend on the canvas left by the preceding frame. Keep
// that canvas through pauses and decode at most two rectangles ahead.
export function playAnimation(
  canvas: HTMLCanvasElement,
  source: AnimationSource,
  onFrame: (index: number) => void,
  onError: () => void,
) {
  const ctx = canvas.getContext('2d')!;
  const { patches, period } = source;
  const ready = new Map<number, ImageBitmap>();
  let next = 0;
  let due = 0;
  let remaining = 0;
  let paused = false;
  let disposed = false;
  let raf = 0;

  function dispose() {
    disposed = true;
    cancelAnimationFrame(raf);
    ready.forEach(image => image.close());
    ready.clear();
  }

  async function decode(index: number) {
    try {
      const image = await createImageBitmap(patchBlob(source, index));
      if (disposed) image.close();
      else ready.set(index, image);
    } catch {
      if (!disposed) {
        dispose();
        onError();
      }
    }
  }

  function tick(now: number) {
    if (disposed || paused) return;
    const image = ready.get(next);
    if (image && now + 0.5 >= due) {
      const { nx, ny, nw, nh, blend } = patches[next];
      if (!blend) ctx.clearRect(nx, ny, nw, nh);
      ctx.drawImage(image, nx, ny);
      image.close();
      ready.delete(next);
      onFrame(next);
      if (disposed || patches.length === 1) return;
      next = (next + 1) % patches.length;
      void decode((next + 1) % patches.length);
      due = due === 0 ? now + period : Math.max(now, due + period);
    }
    raf = requestAnimationFrame(tick);
  }

  void decode(0);
  if (patches.length > 1) void decode(1);
  raf = requestAnimationFrame(tick);
  return {
    dispose,
    setPaused(value: boolean) {
      if (paused === value || disposed) return;
      paused = value;
      if (paused) {
        remaining = Math.max(0, due - performance.now());
        cancelAnimationFrame(raf);
      } else {
        due = performance.now() + remaining;
        raf = requestAnimationFrame(tick);
      }
    },
  };
}
