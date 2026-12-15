"use client";

import { memo, useEffect, useRef, useState } from "react";
import { RotateCcw, Trophy } from "lucide-react";
import { Button } from "@/components/ui/button";

const CANVAS_W = 640;
const CANVAS_H = 220;
const GROUND_Y = 182;
const HIGH_SCORE_KEY = "nextai_dino_high_score";

interface Obstacle {
  x: number;
  width: number;
  height: number;
  y: number;
  kind: "cactus-sm" | "cactus-lg" | "bird";
  wingFrame?: number;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[role='dialog']"));
}

function drawDinoPixelArt(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  ducking: boolean,
  legToggle: boolean,
  dead: boolean,
) {
  ctx.fillStyle = dead ? "#FB7185" : "#F5F3EF";

  if (ducking) {
    // Low crouched dino
    ctx.fillRect(x, y + 10, 34, 14); // torso + neck
    ctx.fillRect(x + 28, y + 6, 16, 12); // forward head
    ctx.fillRect(x - 6, y + 12, 8, 6); // tail
    ctx.fillStyle = "#08090B";
    ctx.fillRect(x + 36, y + 9, 3, 3); // eye
    ctx.fillStyle = "#FFC900";
    if (legToggle) {
      ctx.fillRect(x + 8, y + 24, 5, 6);
      ctx.fillRect(x + 20, y + 24, 5, 4);
    } else {
      ctx.fillRect(x + 8, y + 24, 5, 4);
      ctx.fillRect(x + 20, y + 24, 5, 6);
    }
    return;
  }

  // Head + snout
  ctx.fillRect(x + 14, y, 20, 14);
  ctx.fillRect(x + 22, y + 10, 10, 4);
  // Eye
  ctx.fillStyle = "#08090B";
  ctx.fillRect(x + 20, y + 3, 3, 3);
  // Torso + tail
  ctx.fillStyle = dead ? "#FB7185" : "#F5F3EF";
  ctx.fillRect(x + 6, y + 12, 18, 18);
  ctx.fillRect(x, y + 16, 6, 10);
  ctx.fillRect(x - 4, y + 12, 4, 8);
  // Tiny arm
  ctx.fillStyle = "#FFC900";
  ctx.fillRect(x + 24, y + 16, 5, 3);
  // Legs
  ctx.fillStyle = dead ? "#FB7185" : "#F5F3EF";
  if (legToggle) {
    ctx.fillRect(x + 8, y + 30, 5, 10);
    ctx.fillRect(x + 18, y + 30, 5, 6);
  } else {
    ctx.fillRect(x + 8, y + 30, 5, 6);
    ctx.fillRect(x + 18, y + 30, 5, 10);
  }
}

function drawCactus(ctx: CanvasRenderingContext2D, obs: Obstacle) {
  ctx.fillStyle = "#34D399";
  const cx = obs.x;
  const cy = obs.y;
  const w = obs.width;
  const h = obs.height;
  // Center trunk
  ctx.fillRect(cx + Math.floor(w * 0.35), cy, Math.max(6, Math.floor(w * 0.3)), h);
  // Left & right arms
  ctx.fillRect(cx, cy + Math.floor(h * 0.25), Math.floor(w * 0.35), Math.floor(h * 0.35));
  ctx.fillRect(
    cx + Math.floor(w * 0.65),
    cy + Math.floor(h * 0.18),
    Math.ceil(w * 0.35),
    Math.floor(h * 0.38),
  );
}

function drawBird(ctx: CanvasRenderingContext2D, obs: Obstacle) {
  ctx.fillStyle = "#FFC900";
  ctx.fillRect(obs.x + 4, obs.y + 8, 24, 8);
  ctx.fillRect(obs.x, obs.y + 10, 6, 4); // beak
  if ((obs.wingFrame ?? 0) % 2 === 0) {
    ctx.fillRect(obs.x + 12, obs.y, 8, 8);
  } else {
    ctx.fillRect(obs.x + 12, obs.y + 16, 8, 8);
  }
}

export const DinoRunnerGame = memo(function DinoRunnerGame() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [status, setStatus] = useState<"idle" | "playing" | "gameover">("idle");
  const [score, setScore] = useState(0);
  const [highScore, setHighScore] = useState(0);

  const gameRef = useRef({
    status: "idle" as "idle" | "playing" | "gameover",
    score: 0,
    highScore: 0,
    speed: 330,
    dinoY: GROUND_Y - 40,
    dinoVy: 0,
    grounded: true,
    ducking: false,
    groundOffset: 0,
    spawnIn: 0.9,
    obstacles: [] as Obstacle[],
    legTimer: 0,
    legToggle: false,
    rafId: 0,
    lastTs: 0,
  });

  useEffect(() => {
    try {
      const saved = Number(window.localStorage.getItem(HIGH_SCORE_KEY) ?? "0");
      if (Number.isFinite(saved) && saved > 0) {
        gameRef.current.highScore = saved;
        setHighScore(saved);
      }
    } catch {
      // ignore storage failures
    }
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const g = gameRef.current;

    const drawFrame = () => {
      // Background
      ctx.fillStyle = "#0B0D11";
      ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

      // Subtle stars
      ctx.fillStyle = "rgba(245, 243, 239, 0.14)";
      for (let i = 0; i < 12; i++) {
        const sx = ((i * 97 - g.groundOffset * 0.15) % CANVAS_W + CANVAS_W) % CANVAS_W;
        const sy = 22 + ((i * 43) % 75);
        ctx.fillRect(sx, sy, 2, 2);
      }

      // Ground horizon + pebbles
      ctx.fillStyle = "#2A2F3A";
      ctx.fillRect(0, GROUND_Y, CANVAS_W, 2);
      ctx.fillStyle = "#3B4252";
      for (let i = 0; i < 18; i++) {
        const px = ((i * 54 - g.groundOffset) % CANVAS_W + CANVAS_W) % CANVAS_W;
        ctx.fillRect(px, GROUND_Y + 7 + (i % 3) * 4, (i % 2) + 3, 2);
      }

      // Obstacles
      for (const obs of g.obstacles) {
        if (obs.kind === "bird") drawBird(ctx, obs);
        else drawCactus(ctx, obs);
      }

      // Dino
      drawDinoPixelArt(
        ctx,
        56,
        g.dinoY,
        g.ducking && g.grounded,
        g.legToggle,
        g.status === "gameover",
      );

      // Idle / Game Over overlay hints on canvas
      if (g.status === "idle") {
        ctx.fillStyle = "rgba(245, 243, 239, 0.72)";
        ctx.font = "13px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "center";
        ctx.fillText("Press SPACE or Click to Jump", CANVAS_W / 2, 86);
      } else if (g.status === "gameover") {
        ctx.fillStyle = "#FFC900";
        ctx.font = "bold 15px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "center";
        ctx.fillText("GAME OVER", CANVAS_W / 2, 82);
        ctx.fillStyle = "rgba(245, 243, 239, 0.72)";
        ctx.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.fillText("Press SPACE or Click to Restart", CANVAS_W / 2, 104);
      }
      ctx.textAlign = "left";
    };

    const resetAndStart = () => {
      g.status = "playing";
      g.score = 0;
      g.speed = 330;
      g.dinoY = GROUND_Y - 40;
      g.dinoVy = 0;
      g.grounded = true;
      g.ducking = false;
      g.obstacles = [];
      g.spawnIn = 0.75;
      g.lastTs = performance.now();
      setScore(0);
      setStatus("playing");
    };

    const triggerJump = () => {
      if (g.status !== "playing") {
        resetAndStart();
        return;
      }
      if (g.grounded) {
        g.dinoVy = -540;
        g.grounded = false;
      }
    };

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - (g.lastTs || now)) / 1000));
      g.lastTs = now;

      if (g.status === "playing") {
        g.speed = Math.min(680, g.speed + dt * 9);
        g.groundOffset = (g.groundOffset + g.speed * dt) % CANVAS_W;

        // Dino physics
        const gravity = g.ducking && !g.grounded ? 2600 : 1550;
        g.dinoVy += gravity * dt;
        g.dinoY += g.dinoVy * dt;
        const standHeight = g.ducking && g.grounded ? 30 : 40;
        const floorY = GROUND_Y - standHeight;
        if (g.dinoY >= floorY) {
          g.dinoY = floorY;
          g.dinoVy = 0;
          g.grounded = true;
        }

        // Leg animation & score
        g.legTimer += dt;
        if (g.legTimer >= 0.09) {
          g.legTimer = 0;
          g.legToggle = !g.legToggle;
          g.score += 1;
          setScore(g.score);
          if (g.score > g.highScore) {
            g.highScore = g.score;
            setHighScore(g.highScore);
          }
          for (const obs of g.obstacles) {
            if (obs.kind === "bird") obs.wingFrame = (obs.wingFrame ?? 0) + 1;
          }
        }

        // Spawn obstacles
        g.spawnIn -= dt;
        if (g.spawnIn <= 0) {
          const allowBird = g.score > 140 && Math.random() < 0.25;
          if (allowBird) {
            const flyingLow = Math.random() < 0.55;
            g.obstacles.push({
              x: CANVAS_W + 20,
              width: 32,
              height: 22,
              y: flyingLow ? GROUND_Y - 52 : GROUND_Y - 26,
              kind: "bird",
              wingFrame: 0,
            });
          } else {
            const tall = Math.random() < 0.45;
            const height = tall ? 42 : 28;
            const width = tall ? 22 : 18;
            g.obstacles.push({
              x: CANVAS_W + 20,
              width,
              height,
              y: GROUND_Y - height,
              kind: tall ? "cactus-lg" : "cactus-sm",
            });
          }
          const minGap = Math.max(0.62, 1.15 - (g.speed - 330) / 900);
          g.spawnIn = minGap + Math.random() * 0.7;
        }

        // Move & check collisions (forgiving hitbox)
        const dinoBox = {
          x: 62,
          y: g.dinoY + 5,
          w: g.ducking && g.grounded ? 34 : 20,
          h: standHeight - 10,
        };
        for (let i = g.obstacles.length - 1; i >= 0; i--) {
          const obs = g.obstacles[i]!;
          obs.x -= g.speed * dt;
          if (obs.x + obs.width < -20) {
            g.obstacles.splice(i, 1);
            continue;
          }
          const hit =
            dinoBox.x < obs.x + obs.width - 4 &&
            dinoBox.x + dinoBox.w > obs.x + 4 &&
            dinoBox.y < obs.y + obs.height - 4 &&
            dinoBox.y + dinoBox.h > obs.y + 4;
          if (hit) {
            g.status = "gameover";
            setStatus("gameover");
            try {
              window.localStorage.setItem(HIGH_SCORE_KEY, String(g.highScore));
            } catch {
              // ignore storage errors
            }
            break;
          }
        }
      }

      drawFrame();
      g.rafId = requestAnimationFrame(tick);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      if (e.code === "Space" || e.code === "ArrowUp") {
        e.preventDefault();
        triggerJump();
      } else if (e.code === "ArrowDown") {
        e.preventDefault();
        g.ducking = true;
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "ArrowDown") {
        g.ducking = false;
      }
    };

    const onCanvasPointer = () => triggerJump();

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    canvas.addEventListener("pointerdown", onCanvasPointer);
    g.rafId = requestAnimationFrame(tick);

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      canvas.removeEventListener("pointerdown", onCanvasPointer);
      cancelAnimationFrame(g.rafId);
    };
  }, []);

  const handleRestartClick = () => {
    const g = gameRef.current;
    g.status = "playing";
    g.score = 0;
    g.speed = 330;
    g.dinoY = GROUND_Y - 40;
    g.dinoVy = 0;
    g.grounded = true;
    g.ducking = false;
    g.obstacles = [];
    g.spawnIn = 0.75;
    g.lastTs = performance.now();
    setScore(0);
    setStatus("playing");
  };

  return (
    <div className="w-full max-w-[660px] rounded-2xl border border-border bg-[#0F1115] p-4 shadow-lg space-y-3">
      <div className="flex items-center justify-between gap-2 font-mono text-xs">
        <div className="flex items-center gap-2 text-muted-foreground">
          <span className="inline-block w-2 h-2 rounded-full bg-primary" />
          <span>Dino Runner</span>
          <span className="hidden sm:inline text-[11px] text-neutral-500">
            · Space / ↑ Jump · ↓ Duck
          </span>
        </div>
        <div className="flex items-center gap-4 tabular-nums">
          <span className="inline-flex items-center gap-1 text-neutral-400">
            <Trophy className="w-3.5 h-3.5 text-primary" />
            HI {String(highScore).padStart(5, "0")}
          </span>
          <span className="font-semibold text-foreground">
            {String(score).padStart(5, "0")}
          </span>
        </div>
      </div>

      <canvas
        ref={canvasRef}
        width={CANVAS_W}
        height={CANVAS_H}
        className="w-full h-auto rounded-xl border border-border bg-[#0B0D11] cursor-pointer select-none block touch-manipulation"
      />

      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span>
          {status === "gameover"
            ? "Hit an obstacle — jump again whenever you're ready."
            : status === "playing"
              ? "Dodge cacti and flying drones while your preview spins up."
              : "Click the game or press Space to start playing."}
        </span>
        {status === "gameover" && (
          <Button type="button" size="xs" variant="outline" onClick={handleRestartClick}>
            <RotateCcw className="w-3 h-3" />
            Play again
          </Button>
        )}
      </div>
    </div>
  );
});
