/* voice-preload.js — bridge for the hidden voice-capture window (Phase 1B).
 *
 * contextIsolation on: the page only sees window.voiceCap. Commands flow
 * main → page (voice-start/voice-stop from the Ctrl+Alt+V hotkey), audio
 * flows page → main (voice-clip as an ArrayBuffer → Buffer in main). */
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

let hooks = { start() {}, stop() {} };

contextBridge.exposeInMainWorld("voiceCap", {
  /* page registers { start, stop } handlers */
  onCmd: (h) => { hooks = h && typeof h === "object" ? h : hooks; },
  /* page reports the recorded clip / recorder state back to main */
  sendClip: (bytes) => ipcRenderer.send("voice-clip", bytes),
  sendState: (s) => ipcRenderer.send("voice-state", s),
});

ipcRenderer.on("voice-start", () => { try { hooks.start(); } catch {} });
ipcRenderer.on("voice-stop", () => { try { hooks.stop(); } catch {} });
