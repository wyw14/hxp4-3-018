import type {
  GameState,
  AnchorPoint,
  Connection,
  DrawState,
  ScreenPoint,
  CurvePoint,
  BackgroundStar,
  LevelData
} from './types';
import { Renderer } from './renderer';
import { getLevel, verifyEdge } from './api';
import {
  generateBackgroundStars,
  smoothPath,
  simplifyPath,
  distance,
  clamp
} from './utils';

const SNAP_DISTANCE = 35;
const SAMPLE_INTERVAL = 16;

interface TrackedAnimation {
  id: number;
  type: 'fadeOut' | 'appear' | 'undoFade';
  startTime: number;
  pausedAt: number | null;
  pauseAccumulator: number;
  conn: Connection;
  duration: number;
  startOpacity: number;
  cancelled: boolean;
}

export class Game {
  private canvas: HTMLCanvasElement;
  private renderer: Renderer;
  private state: GameState;
  private backgroundStars: BackgroundStar[] = [];
  private lastTime: number = 0;
  private animationFrameId: number = 0;
  private listeners: Array<() => void> = [];
  private completionTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private trackedAnimations: Map<number, TrackedAnimation> = new Map();
  private nextAnimationId: number = 1;
  private removeTimeouts: Map<number, ReturnType<typeof setTimeout>> = new Map();
  private onPauseChange?: (paused: boolean) => void;

  private onLevelChange?: (level: LevelData) => void;
  private onProgressChange?: (current: number, total: number) => void;
  private onComplete?: (desc: string) => void;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.renderer = new Renderer(canvas);

    this.state = {
      currentLevel: 1,
      levelData: null,
      connections: [],
      completedEdges: new Set(),
      drawState: this.createEmptyDrawState(),
      rotationOffset: 0,
      time: 0,
      showFrequencies: false,
      isComplete: false,
      isPaused: false,
      snapTargetId: null
    };

    this.resize();
    this.bindEvents();
  }

  private createEmptyDrawState(): DrawState {
    return {
      isDrawing: false,
      startAnchorId: null,
      currentPos: null,
      points: [],
      lastSampleTime: 0
    };
  }

  setCallbacks(callbacks: {
    onLevelChange?: (level: LevelData) => void;
    onProgressChange?: (current: number, total: number) => void;
    onComplete?: (desc: string) => void;
    onPauseChange?: (paused: boolean) => void;
  }): void {
    this.onLevelChange = callbacks.onLevelChange;
    this.onProgressChange = callbacks.onProgressChange;
    this.onComplete = callbacks.onComplete;
    this.onPauseChange = callbacks.onPauseChange;
  }

  isPaused(): boolean {
    return this.state.isPaused;
  }

  pause(): void {
    if (this.state.isPaused || this.state.isComplete) return;
    this.state.isPaused = true;
    this.state.drawState = this.createEmptyDrawState();
    this.state.snapTargetId = null;

    this.trackedAnimations.forEach(anim => {
      if (anim.pausedAt === null && !anim.cancelled) {
        anim.pausedAt = performance.now();
      }
    });

    this.onPauseChange?.(true);
  }

  resume(): void {
    if (!this.state.isPaused) return;
    this.state.isPaused = false;
    const now = performance.now();
    this.lastTime = now;

    this.trackedAnimations.forEach(anim => {
      if (anim.pausedAt !== null && !anim.cancelled) {
        anim.pauseAccumulator += now - anim.pausedAt;
        anim.pausedAt = null;
      }
    });

    this.onPauseChange?.(false);
  }

  togglePause(): boolean {
    if (this.state.isPaused) {
      this.resume();
    } else {
      this.pause();
    }
    return this.state.isPaused;
  }

  private resize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.resize(w, h);
    this.backgroundStars = generateBackgroundStars(400, w, h);
  }

  private bindEvents(): void {
    window.addEventListener('resize', () => this.resize());

    this.canvas.addEventListener('mousedown', (e) => this.handleMouseDown(e));
    this.canvas.addEventListener('mousemove', (e) => this.handleMouseMove(e));
    this.canvas.addEventListener('mouseup', () => this.handleMouseUp());
    this.canvas.addEventListener('mouseleave', () => this.handleMouseUp());

    this.canvas.addEventListener('touchstart', (e) => {
      e.preventDefault();
      const t = e.touches[0];
      this.handleMouseDown({ clientX: t.clientX, clientY: t.clientY } as MouseEvent);
    });
    this.canvas.addEventListener('touchmove', (e) => {
      e.preventDefault();
      const t = e.touches[0];
      this.handleMouseMove({ clientX: t.clientX, clientY: t.clientY } as MouseEvent);
    });
    this.canvas.addEventListener('touchend', (e) => {
      e.preventDefault();
      this.handleMouseUp();
    });
  }

  private getCanvasPos(e: MouseEvent): ScreenPoint {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top
    };
  }

  private findNearestAnchor(pos: ScreenPoint): AnchorPoint | null {
    if (!this.state.levelData) return null;

    let nearest: AnchorPoint | null = null;
    let nearestDist = Infinity;

    for (const anchor of this.state.levelData.anchorPoints) {
      const anchorPos = this.renderer.getAnchorScreenPos(anchor, this.state.rotationOffset);
      const d = distance(pos, anchorPos);

      if (d < SNAP_DISTANCE && d < nearestDist) {
        const isValidAnchor = anchor.id.startsWith('a') || anchor.id.startsWith('b') || anchor.id.startsWith('c');
        if (isValidAnchor) {
          nearest = anchor;
          nearestDist = d;
        }
      }
    }

    return nearest;
  }

  private handleMouseDown(e: MouseEvent): void {
    if (this.state.isComplete || this.state.isPaused) return;

    const pos = this.getCanvasPos(e);
    const anchor = this.findNearestAnchor(pos);

    if (anchor) {
      this.state.drawState = {
        isDrawing: true,
        startAnchorId: anchor.id,
        currentPos: pos,
        points: [],
        lastSampleTime: performance.now()
      };
    }
  }

  private handleMouseMove(e: MouseEvent): void {
    if (this.state.isPaused) return;

    const pos = this.getCanvasPos(e);

    if (this.state.drawState.isDrawing) {
      const now = performance.now();
      if (now - this.state.drawState.lastSampleTime >= SAMPLE_INTERVAL) {
        this.state.drawState.points.push({ x: pos.x, y: pos.y });
        this.state.drawState.lastSampleTime = now;
      }
      this.state.drawState.currentPos = pos;

      const endAnchor = this.findNearestAnchor(pos);
      this.state.snapTargetId = (endAnchor && endAnchor.id !== this.state.drawState.startAnchorId)
        ? endAnchor.id
        : null;
    } else {
      const anchor = this.findNearestAnchor(pos);
      this.state.snapTargetId = anchor ? anchor.id : null;
    }
  }

  private async handleMouseUp(): Promise<void> {
    if (!this.state.drawState.isDrawing || !this.state.levelData) {
      this.state.drawState = this.createEmptyDrawState();
      return;
    }

    const ds = this.state.drawState;
    const startId = ds.startAnchorId!;
    let endPos = ds.currentPos;

    if (ds.points.length > 0 && endPos) {
      endPos = this.state.snapTargetId
        ? this.renderer.getAnchorScreenPos(
            this.state.levelData.anchorPoints.find(a => a.id === this.state.snapTargetId)!,
            this.state.rotationOffset
          )
        : ds.points[ds.points.length - 1];
    }

    const endAnchor = this.findNearestAnchor(endPos ?? { x: 0, y: 0 });
    const endId = endAnchor?.id;

    if (startId && endId && startId !== endId) {
      const edgeKey = [startId, endId].sort().join('-');
      const alreadyConnected = this.state.completedEdges.has(edgeKey);

      if (!alreadyConnected) {
        const startAnchor = this.state.levelData.anchorPoints.find(a => a.id === startId)!;
        const startPos = this.renderer.getAnchorScreenPos(startAnchor, this.state.rotationOffset);

        let curvePoints: CurvePoint[] = [{ x: startPos.x, y: startPos.y }, ...ds.points];
        if (endPos) curvePoints.push(endPos);

        curvePoints = simplifyPath(curvePoints, 5);
        curvePoints = smoothPath(curvePoints, 0.5);

        const result = await verifyEdge(this.state.currentLevel, startId, endId);

        const connection: Connection = {
          from: startId,
          to: endId,
          curve: curvePoints,
          valid: result.valid,
          opacity: 0,
          glowIntensity: 0
        };

        this.state.connections.push(connection);
        this.animateConnection(connection);

        if (result.valid) {
          this.state.completedEdges.add(edgeKey);
          this.checkCompletion();
        } else {
          this.scheduleRemoval(startId, endId, 1500);
        }
      }
    }

    this.state.drawState = this.createEmptyDrawState();
    this.state.snapTargetId = null;
  }

  private getEffectiveTime(anim: TrackedAnimation): number {
    const now = anim.pausedAt !== null ? anim.pausedAt : performance.now();
    return now - anim.startTime - anim.pauseAccumulator;
  }

  private runTrackedAnimation(
    anim: TrackedAnimation,
    updateFn: (t: number, anim: TrackedAnimation) => void,
    onComplete?: (anim: TrackedAnimation) => void
  ): void {
    const step = () => {
      if (anim.cancelled) {
        this.trackedAnimations.delete(anim.id);
        return;
      }

      if (anim.pausedAt !== null || this.state.isPaused) {
        this.animationFrameId = requestAnimationFrame(step);
        return;
      }

      const effective = this.getEffectiveTime(anim);
      const t = clamp(effective / anim.duration, 0, 1);
      updateFn(t, anim);

      if (t < 1) {
        this.animationFrameId = requestAnimationFrame(step);
      } else {
        this.trackedAnimations.delete(anim.id);
        onComplete?.(anim);
      }
    };
    this.animationFrameId = requestAnimationFrame(step);
  }

  private animateConnection(conn: Connection): void {
    const animId = this.nextAnimationId++;
    const anim: TrackedAnimation = {
      id: animId,
      type: 'appear',
      startTime: performance.now(),
      pausedAt: this.state.isPaused ? performance.now() : null,
      pauseAccumulator: 0,
      conn,
      duration: 600,
      startOpacity: 0,
      cancelled: false
    };
    this.trackedAnimations.set(animId, anim);

    this.runTrackedAnimation(
      anim,
      (t) => {
        const eased = 1 - Math.pow(1 - t, 3);
        conn.opacity = eased;
        conn.glowIntensity = eased;
      }
    );
  }

  private removeConnection(from: string, to: string): void {
    const idx = this.state.connections.findIndex(
      c => c.from === from && c.to === to
    );
    if (idx >= 0) {
      const conn = this.state.connections[idx];
      const animId = this.nextAnimationId++;
      const anim: TrackedAnimation = {
        id: animId,
        type: 'fadeOut',
        startTime: performance.now(),
        pausedAt: this.state.isPaused ? performance.now() : null,
        pauseAccumulator: 0,
        conn,
        duration: 400,
        startOpacity: conn.opacity,
        cancelled: false
      };
      this.trackedAnimations.set(animId, anim);

      this.runTrackedAnimation(
        anim,
        (t, a) => {
          a.conn.opacity = a.startOpacity * (1 - t);
        },
        () => {
          const i = this.state.connections.findIndex(
            c => c.from === from && c.to === to
          );
          if (i >= 0) this.state.connections.splice(i, 1);
        }
      );
    }
  }

  private checkCompletion(): void {
    if (!this.state.levelData) return;

    const total = this.state.levelData.edges.length;
    const current = this.state.completedEdges.size;

    this.onProgressChange?.(current, total);

    if (current >= total && !this.state.isComplete) {
      this.state.isComplete = true;
      if (this.completionTimeoutId) {
        clearTimeout(this.completionTimeoutId);
      }
      this.completionTimeoutId = setTimeout(() => {
        this.onComplete?.(this.state.levelData!.creatureDescription);
        this.completionTimeoutId = null;
      }, 1500);
    }
  }

  undoLastConnection(): void {
    if (this.state.connections.length === 0 || this.state.isComplete || this.state.isPaused) return;

    const idx = this.state.connections.length - 1;
    const conn = this.state.connections[idx];

    if (conn.valid) {
      const edgeKey = [conn.from, conn.to].sort().join('-');
      this.state.completedEdges.delete(edgeKey);
      this.onProgressChange?.(this.state.completedEdges.size, this.state.levelData?.edges.length ?? 0);
    }

    const animId = this.nextAnimationId++;
    const anim: TrackedAnimation = {
      id: animId,
      type: 'undoFade',
      startTime: performance.now(),
      pausedAt: this.state.isPaused ? performance.now() : null,
      pauseAccumulator: 0,
      conn,
      duration: 300,
      startOpacity: conn.opacity,
      cancelled: false
    };
    this.trackedAnimations.set(animId, anim);

    this.runTrackedAnimation(
      anim,
      (t, a) => {
        a.conn.opacity = a.startOpacity * (1 - t);
      },
      () => {
        const i = this.state.connections.indexOf(conn);
        if (i >= 0) this.state.connections.splice(i, 1);
      }
    );
  }

  private scheduleRemoval(from: string, to: string, delayMs: number): void {
    const animId = this.nextAnimationId++;
    const anim: TrackedAnimation = {
      id: animId,
      type: 'fadeOut',
      startTime: performance.now(),
      pausedAt: this.state.isPaused ? performance.now() : null,
      pauseAccumulator: 0,
      conn: this.state.connections[this.state.connections.length - 1],
      duration: delayMs,
      startOpacity: 1,
      cancelled: false
    };
    this.trackedAnimations.set(animId, anim);

    this.runTrackedAnimation(
      anim,
      () => {},
      () => {
        this.removeConnection(from, to);
      }
    );
  }

  private cancelAllAnimations(): void {
    this.trackedAnimations.forEach(anim => {
      anim.cancelled = true;
    });
    this.trackedAnimations.clear();

    this.removeTimeouts.forEach(timeoutId => {
      clearTimeout(timeoutId);
    });
    this.removeTimeouts.clear();
  }

  resetLevel(): void {
    if (this.completionTimeoutId) {
      clearTimeout(this.completionTimeoutId);
      this.completionTimeoutId = null;
    }

    this.cancelAllAnimations();

    this.state.connections = [];
    this.state.completedEdges = new Set();
    this.state.isComplete = false;
    this.state.isPaused = false;
    this.state.drawState = this.createEmptyDrawState();
    this.state.snapTargetId = null;
    this.onProgressChange?.(0, this.state.levelData?.edges.length ?? 0);
  }

  toggleFrequencies(): boolean {
    this.state.showFrequencies = !this.state.showFrequencies;
    return this.state.showFrequencies;
  }

  async loadLevel(levelId: number): Promise<boolean> {
    if (this.completionTimeoutId) {
      clearTimeout(this.completionTimeoutId);
      this.completionTimeoutId = null;
    }

    this.cancelAllAnimations();

    const data = await getLevel(levelId);
    if (!data) return false;

    this.state.currentLevel = levelId;
    this.state.levelData = data;
    this.state.connections = [];
    this.state.completedEdges = new Set();
    this.state.isComplete = false;
    this.state.isPaused = false;
    this.state.rotationOffset = 0;
    this.state.drawState = this.createEmptyDrawState();
    this.state.snapTargetId = null;
    this.state.showFrequencies = false;

    this.onLevelChange?.(data);
    this.onProgressChange?.(0, data.edges.length);

    return true;
  }

  getCurrentLevel(): number {
    return this.state.currentLevel;
  }

  start(): void {
    this.lastTime = performance.now();
    this.loop();
  }

  stop(): void {
    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
    }
  }

  private loop(): void {
    const now = performance.now();
    let delta: number;
    if (this.state.isPaused) {
      delta = 0;
      this.lastTime = now;
    } else {
      delta = (now - this.lastTime) / 1000;
      this.lastTime = now;
    }

    try {
      this.update(delta);
      this.render();
    } catch (err) {
      console.error('Game loop error:', err);
    }

    this.animationFrameId = requestAnimationFrame(() => this.loop());
  }

  private update(delta: number): void {
    if (this.state.isPaused) {
      this.state.connections.forEach(c => {
        c.opacity = Math.min(c.opacity, 1);
      });
      return;
    }

    this.state.time += delta;

    if (this.state.levelData) {
      this.state.rotationOffset += this.state.levelData.rotationSpeed * delta * 60;
    }

    this.state.connections.forEach(c => {
      c.opacity = Math.min(c.opacity, 1);
    });
  }

  private render(): void {
    this.renderer.beginFrame();

    if (this.state.levelData) {
      this.renderer.drawBackgroundStars(
        this.backgroundStars,
        this.state.rotationOffset,
        this.state.time
      );

      this.renderer.drawLightPollution(this.state.time, this.state.levelData.lightPollution);

      this.renderer.drawCreatureOutline(
        this.state.levelData.anchorPoints,
        this.state.levelData.edges,
        this.state.connections,
        this.state.rotationOffset,
        this.getProgress()
      );

      this.renderer.drawConnections(this.state.connections, this.state.time);

      if (this.state.drawState.isDrawing && this.state.drawState.startAnchorId) {
        const startAnchor = this.state.levelData.anchorPoints.find(
          a => a.id === this.state.drawState.startAnchorId
        );
        if (startAnchor && this.state.drawState.currentPos) {
          this.renderer.drawCurrentPath(
            this.state.drawState.points,
            startAnchor,
            this.state.drawState.currentPos,
            this.state.time,
            this.state.rotationOffset
          );
        }
      }

      const connectedIds = new Set<string>();
      this.state.connections.filter(c => c.valid).forEach(c => {
        connectedIds.add(c.from);
        connectedIds.add(c.to);
      });

      this.renderer.drawAnchorPoints(
        this.state.levelData.anchorPoints,
        this.state.rotationOffset,
        this.state.time,
        this.state.showFrequencies,
        this.state.snapTargetId ?? this.state.drawState.startAnchorId,
        connectedIds
      );

      this.renderer.drawCompletionEffect(this.state.time, this.getProgress());
    }
  }

  private getProgress(): number {
    if (!this.state.levelData) return 0;
    const total = this.state.levelData.edges.length;
    if (total === 0) return 0;
    return this.state.completedEdges.size / total;
  }

  destroy(): void {
    this.stop();
    this.cancelAllAnimations();
    if (this.completionTimeoutId) {
      clearTimeout(this.completionTimeoutId);
      this.completionTimeoutId = null;
    }
    this.listeners.forEach(fn => fn());
  }
}
