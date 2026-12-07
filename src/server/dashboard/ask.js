/*
 * Voice: ask the console out loud, full screen. "How close are you to an edge?"
 *
 * The screen covers the console while it is open: a reactor that moves with
 * your voice while you speak and with the answer while it is spoken, and the
 * words of both underneath as captions. Speech in is Chrome's speech
 * recognition. The answer streams from /api/ask as the model writes it, and a
 * text-to-speech model speaks it: the server cuts the answer into sentences,
 * has each spoken as soon as it is whole, and streams the audio here as one
 * track. After a spoken answer it listens once more for a follow-up, and goes
 * quiet if none comes. Asking only reads: the engine answers from a snapshot
 * and cannot act on anything said here.
 */

import { cost, el, post, svg } from "/lib.js";

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
const TAU = Math.PI * 2;
/** Exchanges kept on screen; older ones scroll away */
const MAX_TURNS = 6;

const WORDS = { ready: "READY", listening: "LISTENING", thinking: "THINKING", speaking: "SPEAKING", answering: "ANSWERING", error: "ERROR" };
/** Colors are roles: you in green, the answer in cyan, thinking in gold. Each state is also named in words. */
const STATE_COLOR = { ready: "--cyan", listening: "--good", thinking: "--gold", answering: "--cyan", speaking: "--cyan", error: "--bad" };

// ------------------------------------------------------------------ icons

const icon = (...children) => svg("svg", { viewBox: "0 0 24 24", width: 22, height: 22, fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" }, ...children);
const micIcon = () => icon(svg("rect", { x: 9, y: 3, width: 6, height: 11, rx: 3 }), svg("path", { d: "M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" }));
const typeIcon = () => icon(svg("rect", { x: 2.5, y: 6, width: 19, height: 12, rx: 2 }), svg("path", { d: "M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" }));
const endIcon = () => icon(svg("path", { d: "M6 6l12 12M18 6L6 18" }));

function rgba(hex, a) {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? [...h].map((c) => c + c).join("") : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

export function askConsole({ prefs, remember }) {
  const st = {
    state: "ready",
    open: false,
    typing: false,
    voiceOn: prefs.voiceOn ?? true,
    voice: prefs.ttsVoice ?? null,
    history: [],
    abort: null,
    heard: "",
    followUp: false,
    /** Whether the answer now playing was to a spoken question */
    spokenTurn: false,
    turn: null,
    status: null,
  };

  // ---------------------------------------------------------------- audio

  const av = { ctx: null, out: null, mic: null, stream: null, routed: false };

  function audioCtx() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!av.ctx) {
      try {
        av.ctx = new AC();
      } catch {
        return null;
      }
    }
    if (av.ctx.state === "suspended") av.ctx.resume().catch(() => {});
    return av.ctx;
  }

  const analyser = (ctx) => {
    const a = ctx.createAnalyser();
    a.fftSize = 128;
    a.smoothingTimeConstant = 0.78;
    return a;
  };

  // Once routed through the audio context the player is heard only through
  // it, so it is routed only while the context is running.
  function routePlayer() {
    if (av.routed) {
      if (av.ctx.state !== "running") av.ctx.resume().catch(() => {});
      return;
    }
    const ctx = audioCtx();
    if (!ctx || ctx.state !== "running") return;
    try {
      const src = ctx.createMediaElementSource(player);
      av.out = analyser(ctx);
      src.connect(av.out);
      av.out.connect(ctx.destination);
      av.routed = true;
    } catch {
      // The reactor falls back to its own motion.
    }
  }

  /** A second listener on the microphone, only to move the reactor. */
  async function openMic() {
    const ctx = audioCtx();
    if (!ctx || av.stream || !navigator.mediaDevices?.getUserMedia) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      if (st.state !== "listening") {
        for (const t of stream.getTracks()) t.stop();
        return;
      }
      av.stream = stream;
      av.mic = analyser(ctx);
      ctx.createMediaStreamSource(stream).connect(av.mic);
    } catch {
      // Recognition still hears; the reactor moves on its own.
    }
  }
  function closeMic() {
    for (const t of av.stream?.getTracks() ?? []) t.stop();
    av.stream = null;
    av.mic = null;
  }

  const player = new Audio();
  player.preload = "auto";
  player.addEventListener("playing", () => setState("speaking"));
  player.addEventListener("ended", () => {
    if (st.state !== "speaking") return;
    setState("ready");
    // A spoken question gets a spoken conversation: listen for a follow-up.
    if (st.open && st.spokenTurn && Recognition) listen({ followUp: true });
  });
  player.addEventListener("error", () => st.state === "speaking" && setState("ready"));
  function play(url) {
    routePlayer();
    player.src = url;
    player.play().catch(() => {
      // Chrome plays sound only after the page has been clicked or typed on.
      note("Click anywhere once so the browser allows sound, then ask again.");
    });
  }
  function hush() {
    player.pause();
    player.removeAttribute("src");
    player.load();
  }

  // ---------------------------------------------------------------- reactor

  const canvas = el("canvas", { class: "vx-canvas", "aria-hidden": "true" });
  const viz = { raf: 0, w: 0, h: 0, dpr: 1, level: 0, bars: new Float32Array(48), colors: {} };
  const resize = new ResizeObserver(() => sizeCanvas());

  function sizeCanvas() {
    const r = canvas.getBoundingClientRect();
    viz.dpr = Math.min(window.devicePixelRatio || 1, 2);
    viz.w = r.width;
    viz.h = r.height;
    canvas.width = Math.max(1, Math.round(r.width * viz.dpr));
    canvas.height = Math.max(1, Math.round(r.height * viz.dpr));
  }

  function colorOf(state) {
    const name = STATE_COLOR[state] ?? "--cyan";
    if (!viz.colors[name]) viz.colors[name] = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#3fd8ff";
    return viz.colors[name];
  }

  /** Levels for each bar: the live sound when there is one, otherwise the state's own motion. */
  function sample(time) {
    const bars = viz.bars;
    const n = bars.length;
    const src = st.state === "listening" ? av.mic : st.state === "speaking" ? av.out : null;
    const s = reducedMotion?.matches ? 0 : time / 1000;
    let data = null;
    if (src) {
      data = new Uint8Array(src.frequencyBinCount);
      src.getByteFrequencyData(data);
    }
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * TAU;
      let target;
      if (data) {
        // A voice lives in the lower bins; spread those over the ring.
        target = data[Math.floor((i / n) * data.length * 0.72)] / 255;
      } else if (st.state === "thinking") {
        target = 0.2 + 0.16 * Math.sin(a * 3 - s * 4);
      } else if (st.state === "listening" || st.state === "speaking") {
        target = 0.22 + 0.18 * Math.abs(Math.sin(a * 5 + s * 5) * Math.sin(s * 2.3 + i));
      } else if (st.state === "answering") {
        target = 0.12 + 0.08 * Math.sin(a * 2 - s * 3);
      } else {
        target = 0.05 + 0.035 * Math.sin(s * 1.3 + a * 2);
      }
      // Quick to rise, slow to fall, as a meter should.
      bars[i] += (target - bars[i]) * (target > bars[i] ? 0.45 : 0.1);
      sum += bars[i];
    }
    viz.level = sum / n;
  }

  function draw(time) {
    viz.raf = requestAnimationFrame(draw);
    const g = canvas.getContext("2d");
    if (!g || !viz.w) return;
    sample(time);
    const { w, h, dpr, level, bars } = viz;
    const hue = colorOf(st.state);
    const spin = reducedMotion?.matches ? 0 : time / 1000;
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(w, h) * 0.24;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);

    // Outer scale, turning slowly.
    g.save();
    g.translate(cx, cy);
    g.rotate(spin * 0.04);
    g.strokeStyle = rgba(hue, 0.22);
    g.lineWidth = 1;
    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * TAU;
      const r0 = R * 1.9;
      const r1 = R * (i % 6 === 0 ? 2.02 : 1.96);
      g.beginPath();
      g.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      g.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
      g.stroke();
    }
    g.restore();

    // Dashed orbit; it races while thinking.
    g.save();
    g.translate(cx, cy);
    g.rotate(-spin * (st.state === "thinking" ? 1.1 : 0.12));
    g.setLineDash([3, 8]);
    g.strokeStyle = rgba(hue, 0.4);
    g.beginPath();
    g.arc(0, 0, R * 1.64, 0, TAU);
    g.stroke();
    g.restore();

    // The sound, as a ring of bars mirrored left and right.
    const N = bars.length * 2;
    g.save();
    g.translate(cx, cy);
    g.rotate(-Math.PI / 2);
    g.lineCap = "round";
    g.lineWidth = Math.max(2, R * 0.034);
    for (let i = 0; i < N; i++) {
      const v = bars[i < bars.length ? i : N - 1 - i];
      const a = (i / N) * TAU;
      const r0 = R * 1.1;
      const r1 = r0 + R * (0.03 + v * 0.46);
      g.strokeStyle = rgba(hue, 0.3 + v * 0.7);
      g.beginPath();
      g.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      g.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
      g.stroke();
    }
    g.restore();

    // The core swells with the sound.
    const core = R * (0.84 + level * 0.4);
    const glow = g.createRadialGradient(cx, cy, 0, cx, cy, core * 1.2);
    glow.addColorStop(0, rgba(hue, 0.5));
    glow.addColorStop(0.55, rgba(hue, 0.16));
    glow.addColorStop(1, rgba(hue, 0));
    g.fillStyle = glow;
    g.beginPath();
    g.arc(cx, cy, core * 1.2, 0, TAU);
    g.fill();
    g.strokeStyle = rgba(hue, 0.85);
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(cx, cy, core * 0.78, 0, TAU);
    g.stroke();
    g.fillStyle = rgba(hue, 0.95);
    g.shadowColor = rgba(hue, 1);
    g.shadowBlur = 20;
    g.beginPath();
    g.arc(cx, cy, R * (0.12 + level * 0.12), 0, TAU);
    g.fill();
    g.shadowBlur = 0;
  }

  // ---------------------------------------------------------------- DOM

  const orb = el(
    "button",
    { class: "ask-orb", type: "button", title: "Voice (V to talk, / to type)", "aria-label": "Open voice", onclick: () => listen() },
    el("span", { class: "ask-orb-ring", "aria-hidden": "true" }),
    el("span", { class: "ask-orb-core", "aria-hidden": "true" }),
    el("span", { class: "ask-orb-label", text: "ASK" })
  );

  const meta = el("span", { class: "vx-meta" });
  const voiceSelect = el("select", {
    class: "ask-voice",
    "aria-label": "Voice",
    onchange: (e) => {
      st.voice = e.target.value;
      remember({ ttsVoice: st.voice });
      preview();
    },
  });
  const previewBtn = el("button", { type: "button", class: "btn", text: "▶", title: "Hear this voice", "aria-label": "Hear this voice", onclick: () => preview() });
  const muteBtn = el("button", { type: "button", class: "btn", onclick: () => { st.voiceOn = !st.voiceOn; remember({ voiceOn: st.voiceOn }); if (!st.voiceOn) hush(); render(); } });

  const stateEl = el("div", { class: "vx-state" });
  const hintEl = el("div", { class: "vx-hint" });
  const script = el("div", { class: "vx-script", "aria-live": "polite" });

  const input = el("input", { class: "vx-input", type: "text", placeholder: "Type a question…", maxlength: "500", "aria-label": "Question" });
  const form = el("form", {
    class: "vx-form",
    hidden: true,
    onsubmit: (e) => {
      e.preventDefault();
      const q = input.value.trim();
      if (!q) return;
      input.value = "";
      ask(q, { spoken: false });
    },
  }, input, el("button", { type: "submit", class: "btn", text: "ASK" }));

  const micLabel = el("span", { class: "vx-btn-label" });
  const micBtn = el("button", { type: "button", class: "vx-mic", onclick: () => toggleListen() }, micIcon(), micLabel);
  const typeBtn = el("button", { type: "button", class: "vx-round", title: "Type (/)", "aria-label": "Type a question", onclick: () => showTyping(!st.typing) }, typeIcon(), el("span", { class: "vx-btn-label", text: "TYPE" }));
  const endBtn = el("button", { type: "button", class: "vx-round", title: "Close (Esc)", "aria-label": "Close voice", onclick: () => close() }, endIcon(), el("span", { class: "vx-btn-label", text: "CLOSE" }));

  const screen = el(
    "div",
    { class: "vx", role: "dialog", "aria-modal": "true", "aria-label": "Voice", hidden: true },
    el("div", { class: "vx-top" },
      el("div", { class: "vx-brand" }, "MARKET", el("b", { text: "·" }), "AI", el("span", { class: "vx-brand-sub", text: "VOICE" })),
      meta,
      el("div", { class: "vx-tools" }, voiceSelect, previewBtn, muteBtn)),
    el("div", { class: "vx-stage" }, canvas, el("div", { class: "vx-status" }, stateEl, hintEl)),
    script,
    el("div", { class: "vx-controls" },
      form,
      el("div", { class: "vx-cluster" }, typeBtn, micBtn, endBtn),
      el("div", { class: "vx-keys", text: Recognition ? "SPACE talk · / type · ESC close" : "/ type · ESC close" }))
  );

  async function loadVoices() {
    try {
      const res = await fetch("/api/ask/voices", { cache: "no-store" });
      const { voices, default: fallback } = await res.json();
      if (!voices.some((v) => v.id === st.voice)) st.voice = fallback;
      const groups = new Map();
      for (const v of voices) {
        if (!groups.has(v.group)) groups.set(v.group, []);
        groups.get(v.group).push(v);
      }
      voiceSelect.replaceChildren(
        ...[...groups].map(([group, list]) =>
          el("optgroup", { label: group }, list.map((v) => el("option", { value: v.id, text: v.label, selected: v.id === st.voice })))
        )
      );
    } catch {
      voiceSelect.hidden = true;
    }
  }

  async function preview() {
    if (!st.voice) return;
    hush();
    try {
      const res = await post("/api/ask/preview", { voice: st.voice });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      st.spokenTurn = false;
      play(body.audio);
    } catch (e) {
      note(`Couldn't play that voice: ${e.message}`);
    }
  }

  function setState(s) {
    st.state = s;
    render();
  }

  function hint() {
    switch (st.state) {
      case "listening":
        return st.followUp ? "Anything else? Listening for a follow-up" : "Go ahead, I'm listening";
      case "thinking":
        return "Reading what the engine sees";
      case "speaking":
        return Recognition ? "Space or the mic to interrupt" : "";
      case "error":
        return "";
      default:
        return Recognition ? "Press space or tap the mic, and ask" : "Type a question below";
    }
  }

  function render() {
    orb.dataset.state = st.state;
    screen.dataset.state = st.state;
    stateEl.textContent = WORDS[st.state] ?? st.state.toUpperCase();
    hintEl.textContent = hint();
    const listening = st.state === "listening";
    micBtn.hidden = !Recognition;
    micBtn.setAttribute("aria-pressed", String(listening));
    micBtn.setAttribute("aria-label", listening ? "Done talking" : "Talk");
    micLabel.textContent = listening ? "DONE" : st.state === "speaking" || st.state === "thinking" ? "INTERRUPT" : "TALK";
    muteBtn.textContent = st.voiceOn ? "VOICE ON" : "VOICE OFF";
    muteBtn.setAttribute("aria-pressed", String(st.voiceOn));
    typeBtn.setAttribute("aria-pressed", String(st.typing));
    const s = st.status;
    meta.textContent = s
      ? s.available
        ? `${String(s.model).split("/").pop()} · ${cost(s.spentToday)} of $${s.dailyBudgetUsd} today`
        : s.reason ?? "Unavailable"
      : "";
    meta.classList.toggle("warn-text", !!s && !s.available);
  }

  // ---------------------------------------------------------------- captions

  /** The exchange being written; a new one pushes the others up and dims them. */
  function freshTurn() {
    if (st.turn && !st.turn.asked && !st.turn.ai.textContent) return st.turn;
    const you = el("p", { class: "vx-you" });
    const ai = el("p", { class: "vx-ai" });
    const node = el("div", { class: "vx-turn" }, you, ai);
    for (const t of script.children) t.classList.add("past");
    script.appendChild(node);
    while (script.children.length > MAX_TURNS) script.firstChild.remove();
    st.turn = { node, you, ai, asked: false };
    return st.turn;
  }
  function dropEmptyTurn() {
    const t = st.turn;
    if (t && !t.asked && !t.you.textContent && !t.ai.textContent) {
      t.node.remove();
      st.turn = null;
      script.lastElementChild?.classList.remove("past");
    }
  }
  /** Something to say that is not an answer: a blocked microphone, a failed voice. */
  function note(text) {
    const t = freshTurn();
    t.you.classList.remove("interim");
    t.ai.textContent = text;
    t.ai.classList.add("vx-error");
    t.asked = true;
  }
  const follow = () => {
    script.scrollTop = script.scrollHeight;
  };

  // ---------------------------------------------------------------- open and close

  const behind = () => document.querySelectorAll(".hud-top, main.deck, footer.bus, #alert");

  function open({ typing = false } = {}) {
    if (!st.open) {
      st.open = true;
      screen.hidden = false;
      for (const n of behind()) n.inert = true;
      // Made inside the click or key press, so the browser allows sound.
      audioCtx();
      sizeCanvas();
      resize.observe(canvas);
      cancelAnimationFrame(viz.raf);
      viz.raf = requestAnimationFrame(draw);
    }
    showTyping(typing || !Recognition);
    if (!typing) micBtn.focus({ preventScroll: true });
    render();
  }

  function close() {
    stopAll();
    st.open = false;
    screen.hidden = true;
    for (const n of behind()) n.inert = false;
    cancelAnimationFrame(viz.raf);
    resize.disconnect();
    orb.focus({ preventScroll: true });
  }

  function stopAll() {
    if (rec) {
      rec.onend = null;
      rec.abort();
      rec = null;
    }
    closeMic();
    dropEmptyTurn();
    st.abort?.abort();
    hush();
    if (st.state !== "error") setState("ready");
  }

  function showTyping(on) {
    st.typing = on;
    form.hidden = !on;
    if (on) input.focus({ preventScroll: true });
    render();
  }

  // ---------------------------------------------------------------- speech in

  let rec = null;

  function toggleListen() {
    if (st.state === "listening") stopListening();
    else listen();
  }

  function listen({ followUp = false } = {}) {
    open();
    if (!Recognition) return;
    st.abort?.abort();
    hush();
    if (rec) {
      rec.onend = null;
      rec.abort();
    }
    st.heard = "";
    st.followUp = followUp;
    const t = freshTurn();
    t.you.textContent = "";
    t.you.classList.add("interim");
    const r = new Recognition();
    rec = r;
    r.lang = "en-US";
    r.interimResults = true;
    r.continuous = false;
    r.onresult = (e) => {
      let text = "";
      for (const res of e.results) text += res[0].transcript;
      st.heard = text;
      t.you.textContent = text;
      follow();
    };
    r.onerror = (e) => {
      // Silence after an answer just means there is no follow-up.
      if (st.followUp && (e.error === "no-speech" || e.error === "aborted")) return;
      const why = {
        "not-allowed": "The microphone is blocked. Allow it for this page in Chrome's address bar.",
        "service-not-allowed": "The microphone is blocked. Allow it for this page in Chrome's address bar.",
        "no-speech": "Didn't catch that. Press space and try again.",
        "audio-capture": "No microphone was found.",
        network: "Speech recognition needs the internet.",
      }[e.error];
      if (why) note(why);
    };
    r.onend = () => {
      if (rec === r) rec = null;
      closeMic();
      const q = st.heard.trim();
      if (q && st.open) {
        ask(q, { spoken: true });
        return;
      }
      dropEmptyTurn();
      if (st.state === "listening") setState("ready");
    };
    setState("listening");
    try {
      r.start();
    } catch {
      setState("ready");
      return;
    }
    openMic();
  }

  function stopListening() {
    rec?.stop();
  }

  // ---------------------------------------------------------------- asking

  async function ask(question, { spoken }) {
    open({ typing: st.typing });
    st.abort?.abort();
    hush();
    const controller = new AbortController();
    st.abort = controller;
    st.spokenTurn = spoken && st.voiceOn;
    st.followUp = false;

    const t = freshTurn();
    t.asked = true;
    t.you.textContent = question;
    t.you.classList.remove("interim");
    t.ai.textContent = "";
    t.ai.classList.remove("vx-error");
    t.ai.classList.add("vx-streaming");
    follow();
    setState("thinking");
    let text = "";
    try {
      const res = await post("/api/ask", { question, history: st.history, speak: st.voiceOn, voice: st.voice }, controller.signal);
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (value) buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.audio) {
            play(msg.audio);
          } else if (typeof msg.t === "string") {
            if (!text && st.state === "thinking" && !st.voiceOn) setState("answering");
            text += msg.t;
            t.ai.textContent = text;
            follow();
          } else if (msg.error) {
            throw new Error(msg.error);
          } else if (msg.done && st.status) {
            st.status = { ...st.status, spentToday: msg.spentToday ?? st.status.spentToday };
          }
        }
        if (done) break;
      }
      t.ai.classList.remove("vx-streaming");
      st.history = [...st.history, { role: "user", content: question }, { role: "assistant", content: text }].slice(-6);
      if (st.state !== "speaking" && (player.paused || !st.voiceOn)) setState("ready");
      else render();
    } catch (e) {
      t.ai.classList.remove("vx-streaming");
      if (controller.signal.aborted) {
        if (!text) t.ai.textContent = "";
        return;
      }
      t.ai.classList.add("vx-error");
      t.ai.textContent = text ? `${text} … ${e.message}` : e.message;
      setState("error");
      setTimeout(() => st.state === "error" && setState("ready"), 4000);
    } finally {
      if (st.abort === controller) st.abort = null;
    }
  }

  // ---------------------------------------------------------------- keys

  /** Keys while the screen is open. The console's own keys wait until it closes. */
  function handleKey(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      if (document.activeElement === input && input.value) input.value = "";
      else close();
      return;
    }
    const focused = document.activeElement?.tagName;
    if (["INPUT", "SELECT", "TEXTAREA"].includes(focused)) return;
    // A focused button takes the space bar as its own click.
    if (e.key === " " && focused === "BUTTON") return;
    if (e.key === " " || e.key === "v" || e.key === "V") {
      e.preventDefault();
      if (!e.repeat) toggleListen();
      return;
    }
    if (e.key === "/") {
      e.preventDefault();
      showTyping(true);
    }
  }

  render();
  loadVoices();
  return {
    orb,
    screen,
    listen,
    open,
    close,
    stopAll,
    handleKey,
    /** Budget and availability, from each state reading */
    update(status) {
      st.status = status ?? null;
      render();
    },
    get isOpen() {
      return st.open;
    },
  };
}
