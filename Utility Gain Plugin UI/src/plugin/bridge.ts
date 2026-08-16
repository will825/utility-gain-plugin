// ─── Rust ⇄ React bridge ─────────────────────────────────────────────────────
//
// nih_plug_webview injects a tiny script (its `src/script.js`) into the page
// *before* our code runs. That script defines:
//
//   window.sendToPlugin(obj)         → JSON.stringify + window.ipc.postMessage
//   window.onPluginMessage(obj)      → we override this to receive messages
//
// So from React we just call `window.sendToPlugin(...)` to talk to Rust, and
// assign `window.onPluginMessage` to hear back. This module wraps both in a
// typed, multi-subscriber API and degrades gracefully to a no-op when the app
// is opened in a plain browser (design/dev), where `window.ipc` is absent.

declare global {
  interface Window {
    ipc?: { postMessage: (msg: string) => void };
    sendToPlugin?: (msg: unknown) => void;
    onPluginMessage?: (msg: PluginMessage) => void;
  }
}

/** True when running inside the plugin's webview (wry injects `window.ipc`). */
export const inPlugin =
  typeof window !== "undefined" && typeof window.ipc !== "undefined";

// Messages Rust sends us.
export interface InitStateMessage {
  type: "init_state";
  width: number;
  height: number;
  gain: number;
  pan: number;
  mono: boolean;
  phase: boolean;
  dc_filter: boolean;
  mute: boolean;
}
export interface ParamChangeMessage {
  type: "param_change";
  gain: number;
  pan: number;
  mono: boolean;
  phase: boolean;
  dc_filter: boolean;
  mute: boolean;
}
export interface MeterMessage {
  type: "meter";
  inL: number;
  inR: number;
  outL: number;
  outR: number;
}
export type PluginMessage = InitStateMessage | ParamChangeMessage | MeterMessage;

type Listener = (msg: PluginMessage) => void;
const listeners = new Set<Listener>();

if (typeof window !== "undefined") {
  window.onPluginMessage = (msg: PluginMessage) => {
    listeners.forEach((l) => l(msg));
  };
}

/** Subscribe to messages from Rust. Returns an unsubscribe function. */
export function onPluginMessage(cb: Listener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function send(msg: unknown): void {
  if (typeof window !== "undefined" && window.sendToPlugin) {
    window.sendToPlugin(msg);
  }
}

// ─── Parameter helpers ───────────────────────────────────────────────────────
//
// Values on the wire are in the Rust parameter's *plain* units:
//   gain → dB (-60..+24),  pan → -1..+1,  bools → 0 | 1
//
// `begin`/`end` bracket a host automation gesture (so a knob drag is recorded
// as one continuous move, not a burst of unrelated points).

export type ParamId = "gain" | "pan" | "mono" | "phase" | "dc_filter" | "mute";

export function beginParam(id: ParamId): void {
  send({ type: "begin", id });
}
export function setParam(id: ParamId, value: number): void {
  send({ type: "set", id, value });
}
export function endParam(id: ParamId): void {
  send({ type: "end", id });
}
/** One atomic begin→set→end, for instantaneous controls (toggles, resets). */
export function gestureSet(id: ParamId, value: number): void {
  beginParam(id);
  setParam(id, value);
  endParam(id);
}

/** Ask Rust for the window size + current parameter values (sent once on load). */
export function requestInit(): void {
  send({ type: "init" });
}
