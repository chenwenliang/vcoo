/** 说明书：docs/reference/modules.md 3.5（改这里时同步更新）。 */

export const OURS_MS = 400;
export const TICK_MS = 250;

export class VideoControl {
  private oursUntil = 0;

  constructor(readonly video: HTMLVideoElement) {}

  play(): Promise<boolean> {
    this.oursUntil = Date.now() + OURS_MS;
    return this.video.play().then(
      () => true,
      () => false,
    );
  }

  pause(): void {
    this.oursUntil = Date.now() + OURS_MS;
    this.video.pause();
  }

  ours(): boolean {
    return Date.now() <= this.oursUntil;
  }
}
