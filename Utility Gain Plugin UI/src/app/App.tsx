import { useState, useRef, useEffect, useCallback } from "react";
import {
  inPlugin,
  onPluginMessage,
  requestInit,
  beginParam,
  setParam,
  endParam,
  gestureSet,
} from "../plugin/bridge";

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

// ─── Meter hook ─────────────────────────────────────────────────────────────
//
// Inside the plugin, the audio thread measures per-channel input/output PEAK
// levels in Rust's process() and pushes them here as { type: "meter", inL, inR,
// outL, outR } — linear amplitudes (|sample|, ~0..>1). We smooth them for a
// natural ballistic feel and keep the existing peak-hold + clip behavior. In a
// plain browser (no host) we fall back to the original animated simulation so
// the UI still looks alive for design work.

interface MeterLevels {
  inL: number; inR: number;
  outL: number; outR: number;
  pkInL: number; pkInR: number;
  pkOutL: number; pkOutR: number;
  clipping: boolean;
}

function useMeter(gain: number, muted: boolean): MeterLevels {
  const gainRef = useRef(gain);
  const mutedRef = useRef(muted);
  gainRef.current = gain;
  mutedRef.current = muted;

  // Latest raw peaks pushed from Rust (linear). Updated outside React state so
  // the animation loop can read them without re-rendering on every message.
  const realRef = useRef({ inL: 0, inR: 0, outL: 0, outR: 0 });

  const simRef = useRef({
    inL: 0, inR: 0, outL: 0, outR: 0, phase: 0,
    pkInL: 0, pkInR: 0, pkOutL: 0, pkOutR: 0,
    pkInLt: 0, pkInRt: 0, pkOutLt: 0, pkOutRt: 0,
  });

  const [levels, setLevels] = useState<MeterLevels>({
    inL: 0, inR: 0, outL: 0, outR: 0,
    pkInL: 0, pkInR: 0, pkOutL: 0, pkOutR: 0,
    clipping: false,
  });

  // Receive real meter data from Rust when running inside the plugin.
  useEffect(() => {
    if (!inPlugin) return;
    return onPluginMessage((msg) => {
      if (msg.type === "meter") {
        realRef.current = { inL: msg.inL, inR: msg.inR, outL: msg.outL, outR: msg.outR };
      }
    });
  }, []);

  useEffect(() => {
    let raf: number;
    let last = 0;
    const s = simRef.current;

    const tick = (time: number) => {
      const dt = Math.min(time - last, 50);
      last = time;

      // Choose the target levels: real peaks from Rust, or the simulation.
      let tInL: number, tInR: number, tOutL: number, tOutR: number;
      if (inPlugin) {
        const r = realRef.current;
        tInL = r.inL; tInR = r.inR; tOutL = r.outL; tOutR = r.outR;
      } else {
        s.phase += dt * 0.0025;
        const base = 0.52 + 0.18 * Math.sin(s.phase) + 0.08 * Math.sin(s.phase * 3.1);
        tInL = clamp(base + (Math.random() - 0.5) * 0.14, 0.02, 0.94);
        tInR = clamp(base + (Math.random() - 0.5) * 0.14 * 0.9, 0.02, 0.94);
        const gainLin = Math.pow(10, gainRef.current / 20);
        tOutL = mutedRef.current ? 0 : clamp(tInL * gainLin, 0, 1.8);
        tOutR = mutedRef.current ? 0 : clamp(tInR * gainLin, 0, 1.8);
      }

      // Ballistics: fast attack, slow release, applied to all four bars.
      const atk = 1 - Math.exp(-dt / 6);
      const rel = 1 - Math.exp(-dt / 90);
      const follow = (cur: number, target: number) =>
        cur < target ? cur + (target - cur) * atk : cur + (target - cur) * rel;

      s.inL = follow(s.inL, tInL);
      s.inR = follow(s.inR, tInR);
      s.outL = follow(s.outL, tOutL);
      s.outR = follow(s.outR, tOutR);
      const outL = s.outL;
      const outR = s.outR;

      const now = performance.now();
      const HOLD = 2200;
      const DECAY = 0.0004;

      if (s.inL > s.pkInL) { s.pkInL = s.inL; s.pkInLt = now; }
      else if (now - s.pkInLt > HOLD) s.pkInL = Math.max(0, s.pkInL - DECAY * dt);
      if (s.inR > s.pkInR) { s.pkInR = s.inR; s.pkInRt = now; }
      else if (now - s.pkInRt > HOLD) s.pkInR = Math.max(0, s.pkInR - DECAY * dt);
      if (outL > s.pkOutL) { s.pkOutL = outL; s.pkOutLt = now; }
      else if (now - s.pkOutLt > HOLD) s.pkOutL = Math.max(0, s.pkOutL - DECAY * dt);
      if (outR > s.pkOutR) { s.pkOutR = outR; s.pkOutRt = now; }
      else if (now - s.pkOutRt > HOLD) s.pkOutR = Math.max(0, s.pkOutR - DECAY * dt);

      setLevels({
        inL: s.inL, inR: s.inR, outL, outR,
        pkInL: s.pkInL, pkInR: s.pkInR,
        pkOutL: s.pkOutL, pkOutR: s.pkOutR,
        clipping: outL > 1 || outR > 1,
      });

      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  return levels;
}

// ─── Meter bar ──────────────────────────────────────────────────────────────

const DB_MIN = -54;
const DB_MAX = 6;
const toDb = (lin: number) => (lin > 0.00001 ? 20 * Math.log10(lin) : -Infinity);
const dbToY = (db: number) => 100 - clamp(((db - DB_MIN) / (DB_MAX - DB_MIN)) * 100, 0, 100);

function MeterBar({
  level,
  peak,
  label,
  width = 9,
}: {
  level: number;
  peak: number;
  label: string;
  width?: number;
}) {
  const lvDb = toDb(level);
  const pkDb = toDb(peak);
  const levelY = dbToY(lvDb);
  const peakY = dbToY(pkDb);
  const isClip = lvDb >= 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3 }}>
      <div
        style={{
          position: "relative",
          width,
          height: 200,
          background: "#080809",
          borderRadius: 2,
          overflow: "hidden",
          boxShadow: "inset 0 1px 3px rgba(0,0,0,0.8)",
        }}
      >
        {/* fill */}
        <div
          style={{
            position: "absolute",
            bottom: 0,
            left: 0,
            right: 0,
            top: `${levelY}%`,
            background: isClip
              ? "#ff5656"
              : "linear-gradient(to bottom, #ff5656 0%, #ffd21e 20%, #3fe37a 58%)",
            boxShadow: "0 0 6px rgba(63,227,122,0.25)",
            transition: "top 18ms linear",
          }}
        />
        {/* peak hold */}
        {peak > 0.002 && (
          <div
            style={{
              position: "absolute",
              top: `${peakY}%`,
              left: 0,
              right: 0,
              height: 2,
              background: pkDb >= 0 ? "#f87171" : pkDb >= -6 ? "#fde047" : "#86efac",
              boxShadow: `0 0 4px ${pkDb >= 0 ? "#ef4444" : "#22c55e"}`,
            }}
          />
        )}
        {/* 0 dBFS tick */}
        <div
          style={{
            position: "absolute",
            top: `${dbToY(0)}%`,
            left: 0,
            right: 0,
            height: 1,
            background: "rgba(255,255,255,0.14)",
            pointerEvents: "none",
          }}
        />
        {/* -12 dBFS tick */}
        <div
          style={{
            position: "absolute",
            top: `${dbToY(-12)}%`,
            left: 0,
            right: 0,
            height: 1,
            background: "rgba(255,255,255,0.08)",
            pointerEvents: "none",
          }}
        />
      </div>
      <span
        style={{
          fontFamily: "'DM Mono', monospace",
          fontSize: 9,
          fontWeight: 500,
          color: "#b4b4bd",
          letterSpacing: "0.08em",
        }}
      >
        {label}
      </span>
    </div>
  );
}

// dB scale labels beside a meter strip
function DbScale() {
  const marks = [0, -6, -12, -24, -48];
  return (
    <div style={{ position: "relative", height: 148, width: 20 }}>
      {marks.map((db) => (
        <div
          key={db}
          style={{
            position: "absolute",
            top: `${dbToY(db)}%`,
            transform: "translateY(-50%)",
            right: 0,
            fontFamily: "'DM Mono', monospace",
            fontSize: 8.5,
            color: "#9a9aa3",
            whiteSpace: "nowrap",
          }}
        >
          {db === 0 ? "0" : db}
        </div>
      ))}
    </div>
  );
}

// ─── Rotary knob ────────────────────────────────────────────────────────────

interface KnobProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue?: number;
  onChange: (v: number) => void;
  // Optional host-automation gesture hooks. `onGestureStart` fires when the user
  // grabs the knob (mouse down / wheel / reset), `onGestureEnd` when they let go.
  // Params wired to Rust use these to bracket a `begin_set`/`end_set` gesture.
  onGestureStart?: () => void;
  onGestureEnd?: () => void;
  size?: number;
  color?: string;
}

function Knob({
  value,
  min,
  max,
  step = 0.1,
  defaultValue = 0,
  onChange,
  onGestureStart,
  onGestureEnd,
  size = 72,
  color = "#f59e0b",
}: KnobProps) {
  const t = (value - min) / (max - min);
  const angle = t * 270 - 135;

  const drag = useRef<{ y: number; v: number } | null>(null);

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      drag.current = { y: e.clientY, v: value };
      onGestureStart?.();
      const onMove = (ev: MouseEvent) => {
        if (!drag.current) return;
        const dy = drag.current.y - ev.clientY;
        const raw = drag.current.v + (dy / 180) * (max - min);
        onChange(Math.round(clamp(raw, min, max) / step) * step);
      };
      const onUp = () => {
        drag.current = null;
        onGestureEnd?.();
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [value, min, max, step, onChange, onGestureStart, onGestureEnd]
  );

  const handleDoubleClick = useCallback(() => {
    onGestureStart?.();
    onChange(defaultValue);
    onGestureEnd?.();
  }, [defaultValue, onChange, onGestureStart, onGestureEnd]);

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      e.preventDefault();
      const dir = e.deltaY < 0 ? 1 : -1;
      onGestureStart?.();
      onChange(clamp(Math.round((value + dir * step) / step) * step, min, max));
      onGestureEnd?.();
    },
    [value, min, max, step, onChange, onGestureStart, onGestureEnd]
  );

  const r = size / 2 - 5;
  const cx = size / 2;
  const cy = size / 2;

  const polar = (deg: number, radius: number) => {
    const rad = ((deg - 90) * Math.PI) / 180;
    return { x: cx + radius * Math.cos(rad), y: cy + radius * Math.sin(rad) };
  };

  const arcPath = (from: number, to: number, radius: number): string => {
    if (Math.abs(to - from) < 0.5) return "";
    const s = polar(from, radius);
    const e = polar(to, radius);
    const large = to - from > 180 ? 1 : 0;
    return `M ${s.x.toFixed(2)} ${s.y.toFixed(2)} A ${radius} ${radius} 0 ${large} 1 ${e.x.toFixed(2)} ${e.y.toFixed(2)}`;
  };

  const indicatorAngle = angle;
  const indX = cx + (r - 7) * Math.cos(((indicatorAngle - 90) * Math.PI) / 180);
  const indY = cy + (r - 7) * Math.sin(((indicatorAngle - 90) * Math.PI) / 180);

  return (
    <div
      style={{ width: size, height: size, position: "relative", cursor: "ns-resize", userSelect: "none", flexShrink: 0 }}
      onMouseDown={handleMouseDown}
      onDoubleClick={handleDoubleClick}
      onWheel={handleWheel}
    >
      <svg width={size} height={size} style={{ position: "absolute", inset: 0, overflow: "visible" }}>
        {/* background track */}
        <path
          d={arcPath(-135, 135, r)}
          fill="none"
          stroke="rgba(255,255,255,0.10)"
          strokeWidth={3.5}
          strokeLinecap="round"
        />
        {/* filled track */}
        {angle > -134 && (
          <path
            d={arcPath(-135, angle, r)}
            fill="none"
            stroke={color}
            strokeWidth={3.5}
            strokeLinecap="round"
            style={{ filter: `drop-shadow(0 0 4px ${color}88)` }}
          />
        )}
        {/* indicator dot */}
        <circle
          cx={indX}
          cy={indY}
          r={2}
          fill={color}
          style={{ filter: `drop-shadow(0 0 3px ${color})` }}
        />
      </svg>
      {/* knob face */}
      <div
        style={{
          position: "absolute",
          inset: 5,
          borderRadius: "50%",
          background: "radial-gradient(circle at 38% 30%, #52525b 0%, #26262d 52%, #16161a 100%)",
          boxShadow:
            "inset 0 1px 0 rgba(255,255,255,0.16), inset 0 -1px 0 rgba(0,0,0,0.45), 0 3px 12px rgba(0,0,0,0.7)",
        }}
      />
    </div>
  );
}

// ─── LED button ─────────────────────────────────────────────────────────────

function LedButton({
  label,
  active,
  onClick,
  color = "#22c55e",
  offText = "OFF",
  onText = "ON",
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  color?: string;
  offText?: string;
  onText?: string;
}) {
  return (
    <button
      onClick={onClick}
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 6,
        padding: "9px 14px 8px",
        minWidth: 74,
        background: active
          ? `linear-gradient(180deg, ${color}22, ${color}0c)`
          : "rgba(255,255,255,0.03)",
        border: `1px solid ${active ? `${color}88` : "rgba(255,255,255,0.12)"}`,
        borderRadius: 6,
        cursor: "pointer",
        transition: "border-color 0.12s, background 0.12s",
        outline: "none",
      }}
    >
      <div
        style={{
          width: 6,
          height: 6,
          borderRadius: "50%",
          background: active ? color : "#2a2a30",
          border: `1px solid ${active ? color : "rgba(255,255,255,0.15)"}`,
          boxShadow: active ? `0 0 6px ${color}, 0 0 15px ${color}70` : "none",
          transition: "all 0.12s",
        }}
      />
      <span
        style={{
          fontFamily: "Inter, system-ui, sans-serif",
          fontSize: 10,
          fontWeight: 700,
          letterSpacing: "0.10em",
          color: active ? "#f4f4f5" : "#d0d0d6",
          textTransform: "uppercase",
          transition: "color 0.12s",
          whiteSpace: "nowrap",
        }}
      >
        {label}
      </span>
      <span
        style={{
          fontFamily: "'DM Mono', monospace",
          fontSize: 8,
          fontWeight: 500,
          letterSpacing: "0.10em",
          color: active ? color : "#71717a",
          textTransform: "uppercase",
          transition: "color 0.12s",
          whiteSpace: "nowrap",
        }}
      >
        {active ? onText : offText}
      </span>
    </button>
  );
}

// ─── Clip indicator ─────────────────────────────────────────────────────────

function ClipLight({ label, lit }: { label: string; lit: boolean }) {
  return (
    <div
      style={{
        width: 22,
        height: 16,
        borderRadius: 3,
        background: lit ? "#ff4d4d" : "#3a1414",
        border: `1px solid ${lit ? "#ff8a8a" : "rgba(248,113,113,0.4)"}`,
        boxShadow: lit ? "0 0 8px #ef4444, 0 0 18px #ef444455" : "none",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        transition: "all 0.08s",
      }}
    >
      <span
        style={{
          fontFamily: "'DM Mono', monospace",
          fontSize: 8.5,
          fontWeight: 600,
          color: lit ? "#fff" : "#e08a8a",
        }}
      >
        {label}
      </span>
    </div>
  );
}

// ─── Main plugin ─────────────────────────────────────────────────────────────

export default function App() {
  const [gain, setGain] = useState(0);
  const [pan, setPan] = useState(0);
  const [muted, setMuted] = useState(false);
  const [mono, setMono] = useState(false);
  const [phase, setPhase] = useState(false);
  const [dc, setDc] = useState(false);
  const [clipLit, setClipLit] = useState(false);
  const clipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const meters = useMeter(gain, muted);

  // ── Rust ⇄ React parameter sync ──
  // On mount, ask Rust for the current parameter values, then listen for updates
  // (host automation, preset recall) and mirror them into React state. This is
  // the DSP/host → UI half of the two-way binding for every parameter.
  //   * gain: dB, used directly (knob domain is dB)
  //   * pan:  Rust is -1..+1; the UI knob/readout use -100..+100, so ×100 here
  //   * bools: mono / phase / dc_filter / mute
  useEffect(() => {
    const unsub = onPluginMessage((msg) => {
      if (msg.type === "init_state" || msg.type === "param_change") {
        setGain(msg.gain);
        setPan(msg.pan * 100);
        setMono(msg.mono);
        setPhase(msg.phase);
        setDc(msg.dc_filter);
        setMuted(msg.mute);
      }
    });
    requestInit();
    return unsub;
  }, []);

  useEffect(() => {
    if (meters.clipping) {
      setClipLit(true);
      if (clipTimerRef.current) clearTimeout(clipTimerRef.current);
      clipTimerRef.current = setTimeout(() => setClipLit(false), 3000);
    }
  }, [meters.clipping]);

  const formatGain = (g: number) => {
    if (Math.abs(g) < 0.05) return "0.0 dB";
    return `${g > 0 ? "+" : ""}${g.toFixed(1)} dB`;
  };

  const formatPan = (p: number) => {
    if (Math.abs(p) < 1) return "CENTER";
    return `${Math.abs(Math.round(p))}${p < 0 ? "L" : "R"}`;
  };

  // Toggle a boolean parameter: flip local state (optimistic) and push one
  // atomic begin→set→end gesture to Rust. `id` matches the Rust param id.
  const toggleBool = (
    id: "mono" | "phase" | "dc_filter" | "mute",
    current: boolean,
    setState: (v: boolean) => void
  ) => {
    const next = !current;
    setState(next);
    gestureSet(id, next ? 1 : 0);
  };

  return (
    <div
      className="size-full"
      style={{
        background: "linear-gradient(170deg, #2a2a32 0%, #222229 45%, #1a1a21 100%)",
        fontFamily: "Inter, system-ui, sans-serif",
        // No text selection / I-beam cursor when dragging knobs.
        userSelect: "none",
        WebkitUserSelect: "none",
        cursor: "default",
      }}
    >
      {/* Plugin window — fills the whole webview, edge to edge (no border/margin). */}
      <div
        style={{
          width: "100%",
          minHeight: "100vh",
          background: "linear-gradient(170deg, #2a2a32 0%, #222229 45%, #1a1a21 100%)",
          overflow: "hidden",
        }}
      >
        {/* ── Body ── */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 0,
            padding: "22px 20px 16px",
          }}
        >
          {/* Input meters */}
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.2em",
                color: "#d4d4d8",
                textTransform: "uppercase",
              }}
            >
              Input
            </span>
            <div
              style={{
                display: "flex",
                gap: 2,
                alignItems: "flex-end",
                padding: "10px 12px 8px",
                background: "#09090b",
                borderRadius: 5,
                border: "1px solid rgba(255,255,255,0.07)",
                boxShadow: "inset 0 2px 6px rgba(0,0,0,0.6)",
              }}
            >
              <DbScale />
              <div style={{ display: "flex", gap: 4 }}>
                <MeterBar level={meters.inL} peak={meters.pkInL} label="L" />
                <MeterBar level={meters.inR} peak={meters.pkInR} label="R" />
              </div>
            </div>
          </div>

          {/* Divider */}
          <div style={{ width: 1, height: 150, background: "rgba(255,255,255,0.07)", margin: "0 18px" }} />

          {/* Center: Gain stacked over Pan */}
          <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 16, alignItems: "center", justifyContent: "center" }}>
            {/* Gain knob */}
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
              <span
                style={{ fontSize: 11, fontWeight: 600, letterSpacing: "0.2em", color: "#d4d4d8", textTransform: "uppercase" }}
              >
                Gain
              </span>
              <Knob
                value={gain}
                min={-60}
                max={24}
                step={0.1}
                defaultValue={0}
                onChange={(v) => {
                  setGain(v);
                  setParam("gain", v);
                }}
                onGestureStart={() => beginParam("gain")}
                onGestureEnd={() => endParam("gain")}
                size={88}
                color="#fbbf24"
              />
              {/* readout */}
              <div
                style={{
                  padding: "5px 14px",
                  background: "#0b0b0e",
                  borderRadius: 5,
                  border: "1px solid rgba(251,191,36,0.22)",
                  fontFamily: "'DM Mono', monospace",
                  fontSize: 15,
                  fontWeight: 500,
                  color: "#fcd34d",
                  letterSpacing: "0.06em",
                  minWidth: 96,
                  textAlign: "center",
                  boxShadow: "inset 0 1px 3px rgba(0,0,0,0.5), 0 0 12px rgba(251,191,36,0.14)",
                }}
              >
                {formatGain(gain)}
              </div>
              <span
                style={{
                  fontFamily: "'DM Mono', monospace",
                  fontSize: 8.5,
                  color: "#8a8a92",
                  letterSpacing: "0.06em",
                }}
              >
                dbl-click to reset
              </span>
            </div>

            {/* Pan knob */}
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
              <span
                style={{ fontSize: 11, fontWeight: 600, letterSpacing: "0.2em", color: "#d4d4d8", textTransform: "uppercase" }}
              >
                Pan
              </span>
              <Knob
                value={pan}
                min={-100}
                max={100}
                step={1}
                defaultValue={0}
                onChange={(v) => {
                  setPan(v);
                  setParam("pan", v / 100); // UI -100..100 → Rust -1..1
                }}
                onGestureStart={() => beginParam("pan")}
                onGestureEnd={() => endParam("pan")}
                size={64}
                color="#22d3ee"
              />
              <div
                style={{
                  fontFamily: "'DM Mono', monospace",
                  fontSize: 13,
                  fontWeight: 500,
                  color: "#38dcf0",
                  letterSpacing: "0.08em",
                  minWidth: 40,
                  textAlign: "center",
                }}
              >
                {formatPan(pan)}
              </div>
            </div>
          </div>

          {/* Divider */}
          <div style={{ width: 1, height: 150, background: "rgba(255,255,255,0.07)", margin: "0 18px" }} />

          {/* Output meters */}
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.2em",
                color: "#d4d4d8",
                textTransform: "uppercase",
              }}
            >
              Output
            </span>
            <div
              style={{
                display: "flex",
                gap: 2,
                alignItems: "flex-end",
                padding: "10px 12px 8px",
                background: "#09090b",
                borderRadius: 5,
                border: "1px solid rgba(255,255,255,0.07)",
                boxShadow: "inset 0 2px 6px rgba(0,0,0,0.6)",
              }}
            >
              {/* When Mono is engaged the output is a single mono signal, so we
                  show one centered bar (width matches the two L/R bars: 9+4+9)
                  instead of a misleading stereo pair. */}
              {mono ? (
                <div style={{ display: "flex" }}>
                  <MeterBar
                    level={Math.max(meters.outL, meters.outR)}
                    peak={Math.max(meters.pkOutL, meters.pkOutR)}
                    label="MONO"
                    width={22}
                  />
                </div>
              ) : (
                <div style={{ display: "flex", gap: 4 }}>
                  <MeterBar level={meters.outL} peak={meters.pkOutL} label="L" />
                  <MeterBar level={meters.outR} peak={meters.pkOutR} label="R" />
                </div>
              )}
              <DbScale />
            </div>
          </div>
        </div>

        {/* ── Footer ── */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 20px 16px",
            borderTop: "1px solid rgba(255,255,255,0.07)",
          }}
        >
          {/* Toggle buttons */}
          <div style={{ display: "flex", gap: 8 }}>
            <LedButton label="Mute" active={muted} onClick={() => toggleBool("mute", muted, setMuted)} color="#ef4444" />
            <LedButton label="Mono" active={mono} onClick={() => toggleBool("mono", mono, setMono)} color="#22d3ee" />
            <LedButton label="Ø Phase" active={phase} onClick={() => toggleBool("phase", phase, setPhase)} color="#a855f7" offText="NORMAL" onText="INVERTED" />
            <LedButton label="DC Filter" active={dc} onClick={() => toggleBool("dc_filter", dc, setDc)} color="#22c55e" />
          </div>

          {/* Clip indicators */}
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span
              style={{
                fontFamily: "'DM Mono', monospace",
                fontSize: 10,
                fontWeight: 500,
                color: "#c4c4cc",
                letterSpacing: "0.12em",
                textTransform: "uppercase",
              }}
            >
              Clip
            </span>
            <div style={{ display: "flex", gap: 3 }}>
              <ClipLight label="L" lit={clipLit} />
              <ClipLight label="R" lit={clipLit} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
