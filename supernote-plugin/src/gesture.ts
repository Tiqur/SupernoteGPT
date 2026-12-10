export interface RawMotionEvent {
  action: number;    // 0=DOWN, 1=UP, 2=MOVE, 3=CANCEL
  toolType: number;  // 0=unknown, 1=finger, 2=pen (stylus)
  x: number;
  y: number;
  timestamp?: number;
}

export interface NormalizedRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface CornerBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GestureOptions {
  screenWidth: number;
  screenHeight: number;
  cornerRegion: CornerBox;
  /** Ignore strokes starting inside top/left toolbar margin if needed */
  minCircleWidth?: number;
  minCircleHeight?: number;
  minPathLength?: number;
}

export type StrokeOutcome =
  | { kind: 'ignore' }
  | { kind: 'normal_pen_up' }
  | { kind: 'ask_trigger'; bbox: NormalizedRect; pointCount: number; durationMs: number };

interface NormPoint {
  nx: number;
  ny: number;
  t: number;
}

export class EraserCornerGestureDetector {
  private opts: Required<GestureOptions>;
  private active = false;
  private points: NormPoint[] = [];

  constructor(opts: GestureOptions) {
    this.opts = {
      screenWidth: opts.screenWidth,
      screenHeight: opts.screenHeight,
      cornerRegion: opts.cornerRegion,
      minCircleWidth: opts.minCircleWidth ?? 0.035,
      minCircleHeight: opts.minCircleHeight ?? 0.025,
      minPathLength: opts.minPathLength ?? 0.14,
    };
  }

  reset(): void {
    this.active = false;
    this.points = [];
  }

  private inCorner(nx: number, ny: number): boolean {
    const c = this.opts.cornerRegion;
    return nx >= c.x && nx <= c.x + c.width && ny >= c.y && ny <= c.y + c.height;
  }

  onMotion(ev: RawMotionEvent): StrokeOutcome {
    // Only respond to stylus/pen (toolType === 2); ignore finger taps/swipes (toolType === 1)
    if (ev.toolType !== 2) {
      return { kind: 'ignore' };
    }

    const nx = Math.max(0, Math.min(1, ev.x / this.opts.screenWidth));
    const ny = Math.max(0, Math.min(1, ev.y / this.opts.screenHeight));
    const t = ev.timestamp ?? Date.now();

    if (ev.action === 0) {
      // ACTION_DOWN: start tracking new pen stroke
      this.active = true;
      this.points = [{ nx, ny, t }];
      return { kind: 'ignore' };
    }

    if (ev.action === 2) {
      // ACTION_MOVE
      if (!this.active) return { kind: 'ignore' };
      const last = this.points[this.points.length - 1];
      const dx = nx - last.nx;
      const dy = ny - last.ny;
      // Thin dense EMR samples slightly (> 0.002 normalized distance)
      if (dx * dx + dy * dy >= 0.000004) {
        this.points.push({ nx, ny, t });
      }
      return { kind: 'ignore' };
    }

    if (ev.action === 3) {
      // ACTION_CANCEL
      this.reset();
      return { kind: 'ignore' };
    }

    if (ev.action === 1) {
      // ACTION_UP
      if (!this.active || this.points.length < 2) {
        this.reset();
        return { kind: 'normal_pen_up' };
      }

      this.points.push({ nx, ny, t });
      const pts = this.points;
      this.reset();

      // Check if the end of the stroke (last 15% of points or final point) entered the trigger corner
      const tailStart = Math.max(0, pts.length - Math.max(3, Math.ceil(pts.length * 0.15)));
      let cornerHitIndex = -1;
      for (let i = tailStart; i < pts.length; i++) {
        if (this.inCorner(pts[i].nx, pts[i].ny)) {
          cornerHitIndex = i;
          break;
        }
      }

      if (cornerHitIndex === -1) {
        return { kind: 'normal_pen_up' };
      }

      // Isolate the circled question points by trimming the final straight tail into the corner.
      // Walk backward from cornerHitIndex while points are monotonically approaching the corner.
      const cornerCenterX = this.opts.cornerRegion.x + this.opts.cornerRegion.width * 0.5;
      const cornerCenterY = this.opts.cornerRegion.y + this.opts.cornerRegion.height * 0.5;
      let circleEnd = cornerHitIndex;
      while (circleEnd > 4) {
        const curr = pts[circleEnd];
        const prev = pts[circleEnd - 1];
        const dCurr = Math.hypot(cornerCenterX - curr.nx, cornerCenterY - curr.ny);
        const dPrev = Math.hypot(cornerCenterX - prev.nx, cornerCenterY - prev.ny);
        // Stop trimming once we're no longer moving straight toward the corner (we hit the circle loop)
        if (dPrev <= dCurr + 0.003) break;
        circleEnd--;
      }

      const circlePts = pts.slice(0, Math.max(3, circleEnd + 1));
      if (circlePts.length < 4) {
        return { kind: 'normal_pen_up' };
      }

      let left = 1;
      let top = 1;
      let right = 0;
      let bottom = 0;
      let pathLen = 0;

      for (let i = 0; i < circlePts.length; i++) {
        const p = circlePts[i];
        if (p.nx < left) left = p.nx;
        if (p.nx > right) right = p.nx;
        if (p.ny < top) top = p.ny;
        if (p.ny > bottom) bottom = p.ny;
        if (i > 0) {
          pathLen += Math.hypot(p.nx - circlePts[i - 1].nx, p.ny - circlePts[i - 1].ny);
        }
      }

      const width = right - left;
      const height = bottom - top;

      // Reject accidental corner taps or tiny stray marks
      if (
        width < this.opts.minCircleWidth ||
        height < this.opts.minCircleHeight ||
        pathLen < this.opts.minPathLength
      ) {
        return { kind: 'normal_pen_up' };
      }

      return {
        kind: 'ask_trigger',
        bbox: {
          left: Math.max(0, left),
          top: Math.max(0, top),
          right: Math.min(1, right),
          bottom: Math.min(1, bottom),
        },
        pointCount: pts.length,
        durationMs: Math.max(0, pts[pts.length - 1].t - pts[0].t),
      };
    }

    return { kind: 'ignore' };
  }
}
