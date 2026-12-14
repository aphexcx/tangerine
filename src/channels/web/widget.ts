export const WIDGET_SCRIPT = String.raw`(function () {
  "use strict";
  var script = document.currentScript;
  if (!script) return;
  var key = script.getAttribute("data-key");
  if (!key) return;
  var api = script.getAttribute("data-api") || new URL(script.src).origin;
  var memoryOnly = script.getAttribute("data-storage") !== "session";
  var host = document.createElement("div");
  host.setAttribute("data-tangerine-chat", "");
  document.body.appendChild(host);
  var root = host.attachShadow({ mode: "closed" });
  var style = document.createElement("style");
  style.textContent = [
    ":host{all:initial;--tg-paper:#f8f6ef;--tg-surface:#fffdf8;--tg-tint:#eef0e5;--tg-ink:#263529;--tg-muted:#555e52;--tg-line:#d9d8cb;--tg-color:#b23f19;--tg-on-color:#ffffff;--tg-accent:#3d6b35;--tg-danger:#a1281a;--tg-shadow:0 22px 60px rgba(38,53,41,.18);--tg-glow:rgba(178,63,25,.32);color-scheme:light}",
    ":host([data-theme=dark]){--tg-paper:#141a15;--tg-surface:#1c241d;--tg-tint:#19211a;--tg-ink:#f1eee4;--tg-muted:#b9bdb0;--tg-line:#343f35;--tg-color:#ff9a6b;--tg-on-color:#1d120b;--tg-accent:#9bd08a;--tg-danger:#ffb4a0;--tg-shadow:0 22px 60px rgba(0,0,0,.42);--tg-glow:rgba(0,0,0,.5);color-scheme:dark}",
    "@media (prefers-color-scheme:dark){:host(:not([data-theme=light])){--tg-paper:#141a15;--tg-surface:#1c241d;--tg-tint:#19211a;--tg-ink:#f1eee4;--tg-muted:#b9bdb0;--tg-line:#343f35;--tg-color:#ff9a6b;--tg-on-color:#1d120b;--tg-accent:#9bd08a;--tg-danger:#ffb4a0;--tg-shadow:0 22px 60px rgba(0,0,0,.42);--tg-glow:rgba(0,0,0,.5);color-scheme:dark}}",
    "[hidden]{display:none!important}",
    ".tg-launcher{position:fixed;right:18px;bottom:18px;z-index:2147483000;display:inline-flex;align-items:center;gap:10px;min-height:50px;padding:9px 18px 9px 9px;border:0;border-radius:999px;background:var(--tg-color);color:var(--tg-on-color);font:600 14px/1 system-ui,-apple-system,\"Segoe UI\",Roboto,Arial,sans-serif;cursor:pointer;box-shadow:0 14px 34px var(--tg-glow);transition:transform 160ms ease,box-shadow 160ms ease}",
    ".tg-launcher:hover{transform:translateY(-1px)}",
    ".tg-launcher:focus-visible{outline:3px solid var(--tg-accent);outline-offset:3px}",
    ".tg-launcher[data-icon-only]{padding:9px}",
    ".tg-launcher .tg-logo{width:32px;height:32px;border-radius:999px;background:#fffdf8}",
    ".tg-launcher .tg-logo svg{width:23px;height:23px}",
    ".tg-panel{position:fixed;right:18px;bottom:80px;z-index:2147483001;width:min(380px,calc(100vw - 24px));height:min(560px,calc(100vh - 116px));background:var(--tg-surface);color:var(--tg-ink);border:1px solid var(--tg-line);border-radius:22px;box-shadow:var(--tg-shadow);display:none;flex-direction:column;overflow:hidden;font:15px/1.5 system-ui,-apple-system,\"Segoe UI\",Roboto,Arial,sans-serif}",
    ".tg-panel[data-open]{display:flex;animation:tg-in 180ms ease-out}",
    "@keyframes tg-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}",
    "@media (prefers-reduced-motion:reduce){.tg-panel[data-open]{animation:none}.tg-launcher{transition:none}}",
    ":host([data-position=left]) .tg-launcher{right:auto;left:18px}",
    ":host([data-position=left]) .tg-panel{right:auto;left:18px}",
    ":host([data-font=large]) .tg-panel{font-size:17px}",
    ":host([data-font=large]) .tg-title{font-size:23px}",
    ".tg-head{display:flex;align-items:center;gap:12px;padding:16px;background:linear-gradient(180deg,var(--tg-surface),var(--tg-paper));border-bottom:1px solid var(--tg-line)}",
    ".tg-logo{width:38px;height:38px;border-radius:12px;background:var(--tg-tint);display:grid;place-items:center;flex:none;overflow:hidden}",
    ".tg-logo svg{width:27px;height:27px;display:block}",
    ".tg-logo img{width:100%;height:100%;object-fit:contain;display:block}",
    ".tg-headings{flex:1;min-width:0}",
    ".tg-eyebrow{font:700 10px/1.2 system-ui,-apple-system,\"Segoe UI\",Roboto,Arial,sans-serif;letter-spacing:.14em;text-transform:uppercase;color:var(--tg-accent)}",
    ".tg-title{margin-top:3px;font:400 20px/1.2 Georgia,\"Times New Roman\",serif;letter-spacing:-.02em;color:var(--tg-ink);overflow-wrap:anywhere}",
    ".tg-close{flex:none;width:34px;height:34px;border:0;border-radius:999px;background:transparent;color:var(--tg-muted);font:400 22px/1 system-ui,sans-serif;cursor:pointer}",
    ".tg-close:hover{background:var(--tg-tint);color:var(--tg-ink)}",
    ".tg-close:focus-visible{outline:2px solid var(--tg-color);outline-offset:1px}",
    ".tg-log{flex:1;overflow:auto;padding:16px;display:flex;flex-direction:column;gap:9px}",
    ".tg-msg{max-width:88%;padding:9px 13px;border-radius:16px;white-space:pre-wrap;overflow-wrap:anywhere}",
    ".tg-user{align-self:flex-end;background:var(--tg-color);color:var(--tg-on-color);border-bottom-right-radius:5px}",
    ".tg-agent{align-self:flex-start;background:var(--tg-tint);color:var(--tg-ink);border-bottom-left-radius:5px}",
    ".tg-error{align-self:center;padding:6px 10px;border-radius:999px;background:var(--tg-tint);color:var(--tg-danger);font-size:12px;text-align:center}",
    ".tg-status{padding:0 16px 8px;color:var(--tg-muted);font-size:12px;min-height:16px}",
    ".tg-form{display:flex;gap:8px;padding:12px;border-top:1px solid var(--tg-line);background:var(--tg-surface)}",
    ".tg-input{flex:1;min-width:0;border:1px solid var(--tg-line);border-radius:12px;padding:11px 12px;background:var(--tg-paper);color:var(--tg-ink);font:inherit}",
    ".tg-input::placeholder{color:var(--tg-muted)}",
    ".tg-input:focus{outline:none;border-color:var(--tg-color);box-shadow:0 0 0 3px color-mix(in srgb,var(--tg-color) 18%,transparent)}",
    ".tg-send{border:0;border-radius:12px;padding:0 16px;background:var(--tg-color);color:var(--tg-on-color);font:600 14px/1 system-ui,-apple-system,\"Segoe UI\",Roboto,Arial,sans-serif;cursor:pointer}",
    ".tg-send:focus-visible{outline:2px solid var(--tg-accent);outline-offset:2px}",
    ".tg-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:0 16px 12px;color:var(--tg-muted);font-size:11px}",
    ".tg-power{white-space:nowrap}",
    ".tg-power b{color:var(--tg-color);font-weight:700}",
    ".tg-legal{display:flex;gap:10px}",
    ".tg-legal a{color:var(--tg-muted);text-decoration:underline;text-underline-offset:2px}",
    ".tg-legal a:hover{color:var(--tg-color)}",
    "@media (max-width:480px){.tg-panel{right:12px;left:12px;width:auto}:host([data-position=left]) .tg-panel{left:12px;right:12px}}"
  ].join("");
  root.appendChild(style);
  var MARK = '<svg viewBox="0 0 64 64" aria-hidden="true" focusable="false"><circle cx="32" cy="38" r="24" fill="#f5610b"/><path d="M32 17C32 6 44 2 52 5C50 14 42 19 32 17Z" fill="#4d8600"/><rect x="30" y="5" width="4" height="13" rx="2" fill="#7a4a16"/></svg>';
  function attr(name) { return script.getAttribute(name); }
  function colorValue(value) {
    return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value) ? value : null;
  }
  function httpsUrl(value) {
    return typeof value === "string" && /^https:\/\//i.test(value) ? value : null;
  }
  var initial = {
    color: colorValue(attr("data-color")),
    accent: colorValue(attr("data-accent-color")),
    logo: httpsUrl(attr("data-logo")),
    position: attr("data-position") === "bottom-left" ? "left" : (attr("data-position") === "bottom-right" ? "right" : null),
    launcher: attr("data-launcher-text"),
    font: attr("data-font-size") === "large" ? "large" : null,
    theme: attr("data-theme") === "dark" ? "dark" : (attr("data-theme") === "light" ? "light" : null)
  };
  function channelLuminance(value) {
    var channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
  }
  function luminance(value) {
    var n = parseInt(value.slice(1), 16);
    return 0.2126 * channelLuminance((n >> 16) & 255) + 0.7152 * channelLuminance((n >> 8) & 255) + 0.0722 * channelLuminance(n & 255);
  }
  function onColor(value) {
    var background = luminance(value);
    var white = 1.05 / (background + 0.05);
    var ink = (background + 0.05) / (luminance("#1d120b") + 0.05);
    return white >= ink ? "#ffffff" : "#1d120b";
  }
  function glowColor(value) {
    var n = parseInt(value.slice(1), 16);
    return "rgba(" + ((n >> 16) & 255) + "," + ((n >> 8) & 255) + "," + (n & 255) + ",.32)";
  }
  function applyColor(value) {
    var hex = colorValue(value);
    if (!hex) return;
    host.style.setProperty("--tg-color", hex);
    host.style.setProperty("--tg-on-color", onColor(hex));
    host.style.setProperty("--tg-glow", glowColor(hex));
  }
  function applyAccent(value) {
    var hex = colorValue(value);
    if (hex) host.style.setProperty("--tg-accent", hex);
  }
  function createLogo() {
    var el = document.createElement("span");
    el.className = "tg-logo";
    el.innerHTML = MARK;
    return el;
  }
  function paintLogo(el, url) {
    el.textContent = "";
    if (!url) { el.innerHTML = MARK; return; }
    var img = document.createElement("img");
    img.src = url;
    img.alt = "";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.onerror = function () { el.innerHTML = MARK; };
    el.appendChild(img);
  }
  var launcher = document.createElement("button");
  launcher.className = "tg-launcher";
  launcher.type = "button";
  launcher.setAttribute("aria-label", "Open maintenance chat");
  var launcherLogo = createLogo();
  var launcherLabel = document.createElement("span");
  launcherLabel.className = "tg-launch-text";
  launcherLabel.textContent = "Chat with us";
  launcher.appendChild(launcherLogo);
  launcher.appendChild(launcherLabel);
  var panel = document.createElement("section");
  panel.className = "tg-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-labelledby", "tg-title");
  var head = document.createElement("div");
  head.className = "tg-head";
  var headLogo = createLogo();
  var headings = document.createElement("div");
  headings.className = "tg-headings";
  var eyebrow = document.createElement("div");
  eyebrow.className = "tg-eyebrow";
  eyebrow.textContent = "Tangerine";
  var title = document.createElement("div");
  title.className = "tg-title";
  title.id = "tg-title";
  title.textContent = "Maintenance chat";
  headings.appendChild(eyebrow);
  headings.appendChild(title);
  var close = document.createElement("button");
  close.className = "tg-close";
  close.type = "button";
  close.setAttribute("aria-label", "Close chat");
  close.textContent = "\u00d7";
  head.appendChild(headLogo);
  head.appendChild(headings);
  head.appendChild(close);
  var log = document.createElement("div");
  log.className = "tg-log";
  log.setAttribute("role", "log");
  log.setAttribute("aria-live", "polite");
  var status = document.createElement("div");
  status.className = "tg-status";
  status.setAttribute("aria-live", "polite");
  var form = document.createElement("form");
  form.className = "tg-form";
  var input = document.createElement("input");
  input.className = "tg-input";
  input.type = "text";
  input.maxLength = 2000;
  input.placeholder = "Type your message";
  input.setAttribute("aria-label", "Message");
  var send = document.createElement("button");
  send.className = "tg-send";
  send.type = "submit";
  send.textContent = "Send";
  form.appendChild(input);
  form.appendChild(send);
  var foot = document.createElement("div");
  foot.className = "tg-foot";
  var power = document.createElement("span");
  power.className = "tg-power";
  power.appendChild(document.createTextNode("Powered by "));
  var powerName = document.createElement("b");
  powerName.textContent = "Tangerine";
  power.appendChild(powerName);
  var legal = document.createElement("div");
  legal.className = "tg-legal";
  legal.hidden = true;
  foot.appendChild(power);
  foot.appendChild(legal);
  panel.appendChild(head);
  panel.appendChild(log);
  panel.appendChild(status);
  panel.appendChild(form);
  panel.appendChild(foot);
  root.appendChild(launcher);
  root.appendChild(panel);

  function setLauncherText(text) {
    var value = typeof text === "string" ? text.trim() : "";
    launcherLabel.textContent = value;
    if (value) launcher.removeAttribute("data-icon-only");
    else launcher.setAttribute("data-icon-only", "");
  }
  function renderLegal(links) {
    legal.textContent = "";
    if (!links) { legal.hidden = true; return; }
    [["privacy", "Privacy"], ["terms", "Terms"]].forEach(function (item) {
      var href = httpsUrl(links[item[0]]);
      if (!href) return;
      var link = document.createElement("a");
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = item[1];
      legal.appendChild(link);
    });
    legal.hidden = !legal.childNodes.length;
  }
  function applyBranding(branding) {
    if (!branding) return;
    applyColor(branding.color);
    applyAccent(branding.accentColor);
    if (branding.position === "bottom-left") host.setAttribute("data-position", "left");
    else if (branding.position === "bottom-right") host.setAttribute("data-position", "right");
    if (branding.fontSize === "large") host.setAttribute("data-font", "large");
    else if (branding.fontSize === "default") host.removeAttribute("data-font");
    if (branding.darkMode === "dark" || branding.darkMode === "light") host.setAttribute("data-theme", branding.darkMode);
    else if (branding.darkMode === "auto") host.removeAttribute("data-theme");
    if (typeof branding.launcherText === "string") setLauncherText(branding.launcherText);
    var logo = httpsUrl(branding.logoUrl);
    if (logo) { paintLogo(headLogo, logo); paintLogo(launcherLogo, logo); }
    if (branding.title) title.textContent = branding.title;
    if (branding.legalLinks) renderLegal(branding.legalLinks);
  }
  if (initial.color) applyColor(initial.color);
  if (initial.accent) applyAccent(initial.accent);
  if (initial.position) host.setAttribute("data-position", initial.position);
  if (initial.font) host.setAttribute("data-font", initial.font);
  if (initial.theme) host.setAttribute("data-theme", initial.theme);
  if (initial.launcher !== null) setLauncherText(initial.launcher);
  if (initial.logo) { paintLogo(headLogo, initial.logo); paintLogo(launcherLogo, initial.logo); }

  var configPromise = null;
  config().then(function (data) {
    applyBranding(data.branding);
    if (!data.branding || !data.branding.title) title.textContent = data.propertyName || "Maintenance chat";
  }).catch(function () {});

  var token = null;
  var sessionId = null;
  var socket = null;
  var wsAttempts = 0;
  var streamAbort = null;
  var lastEventId = 0;
  var currentAgent = null;
  var opened = false;

  function setStatus(text) { status.textContent = text || ""; }
  function add(role, text) {
    var el = document.createElement("div");
    el.className = "tg-msg " + role;
    el.textContent = text;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }
  function clearAgent() { currentAgent = null; }
  function agentBubble() {
    if (!currentAgent) currentAgent = add("tg-agent", "");
    return currentAgent;
  }
  function config() {
    if (configPromise) return configPromise;
    configPromise = fetch(api + "/widget/v1/config", {
      headers: { "X-Tangerine-Key": key },
      credentials: "omit"
    }).then(function (r) {
      if (!r.ok) throw new Error("config failed");
      return r.json();
    }).catch(function (err) {
      configPromise = null;
      throw err;
    });
    return configPromise;
  }
  function restoreSession() {
    if (memoryOnly) return;
    try {
      var saved = JSON.parse(sessionStorage.getItem("tg-" + key) || "null");
      if (!saved || !saved.sessionId || !saved.token) return;
      if (saved.expiresAt && new Date(saved.expiresAt).getTime() <= Date.now()) {
        sessionStorage.removeItem("tg-" + key);
        return;
      }
      sessionId = saved.sessionId;
      token = saved.token;
    } catch (e) {}
  }
  function createSession() {
    return fetch(api + "/widget/v1/sessions", {
      method: "POST",
      headers: { "X-Tangerine-Key": key, "Content-Type": "application/json" },
      credentials: "omit",
      body: "{}"
    }).then(function (r) {
      if (!r.ok) throw new Error("session failed");
      return r.json();
    }).then(function (data) {
      sessionId = data.sessionId;
      token = data.token;
      if (!memoryOnly) { try { sessionStorage.setItem("tg-" + key, JSON.stringify(data)); } catch (e) {} }
      return data;
    });
  }
  function authHeaders() {
    return { "Authorization": "Bearer " + token, "Content-Type": "application/json" };
  }
  function renderTurns(turns) {
    if (!turns || !turns.length) return;
    log.textContent = "";
    turns.forEach(function (turn) {
      if (turn.role === "caller" || turn.role === "agent") add(turn.role === "caller" ? "tg-user" : "tg-agent", turn.content);
    });
    clearAgent();
  }
  function loadTranscript() {
    if (!sessionId) return Promise.resolve();
    return fetch(api + "/widget/v1/sessions/" + sessionId + "/transcript", {
      headers: authHeaders(), credentials: "omit"
    }).then(function (r) { return r.ok ? r.json() : null; }).then(function (data) {
      if (data) renderTurns(data.turns);
    }).catch(function () {});
  }
  function handleReady(data) {
    if (typeof data.lastEventId === "number") lastEventId = data.lastEventId;
    renderTurns(data.turns);
  }
  function sendMessage(text) {
    if (!sessionId) return;
    add("tg-user", text);
    setStatus("Sending\u2026");
    fetch(api + "/widget/v1/sessions/" + sessionId + "/messages", {
      method: "POST", headers: authHeaders(), credentials: "omit",
      body: JSON.stringify({ text: text })
    }).then(function (r) {
      if (!r.ok) throw new Error("send failed");
      setStatus("");
    }).catch(function () { setStatus("Message failed. Try again."); });
  }
  function handleEvent(event) {
    if (event.type === "ready") { handleReady(event); return; }
    if (event.type === "typing") { setStatus("The office is typing\u2026"); return; }
    if (event.type === "delta") { agentBubble().textContent += event.text; setStatus(""); return; }
    if (event.type === "message") { agentBubble().textContent = event.text; setStatus(""); clearAgent(); return; }
    if (event.type === "interrupted") { clearAgent(); setStatus(""); return; }
    if (event.type === "error") { add("tg-error", event.message || "Something went wrong."); setStatus(""); clearAgent(); return; }
    if (event.type === "closed") { setStatus("This conversation has ended."); if (socket) { socket.onclose = null; socket.close(); socket = null; } }
  }
  function connectWebSocket() {
    if (!sessionTokenReady()) return;
    if (socket) { socket.onclose = null; socket.close(); socket = null; }
    var url = (api.replace(/^http/, "ws")) + "/widget/v1/sessions/" + sessionId + "/ws";
    var ws;
    try { ws = new WebSocket(url, ["tg-token." + token]); } catch (e) { connectSse(); return; }
    socket = ws;
    ws.onopen = function () { wsAttempts = 0; setStatus(""); };
    ws.onmessage = function (msg) {
      var data;
      try { data = JSON.parse(msg.data); } catch (e) { return; }
      if (data.type === "ready") { handleReady(data); return; }
      if (typeof data.id === "number") lastEventId = data.id;
      handleEvent(data.event || data);
    };
    ws.onerror = function () { setStatus("Reconnecting\u2026"); };
    ws.onclose = function () {
      socket = null;
      if (!opened) return;
      loadTranscript();
      wsAttempts += 1;
      if (wsAttempts >= 2) { connectSse(); return; }
      setStatus("Reconnecting\u2026");
      setTimeout(function () { connectWebSocket(); }, 2000);
    };
  }
  function connectSse() {
    if (!sessionTokenReady()) return;
    if (streamAbort) streamAbort.abort();
    streamAbort = new AbortController();
    fetch(api + "/widget/v1/sessions/" + sessionId + "/events", {
      headers: { "Authorization": "Bearer " + token, "Last-Event-ID": String(lastEventId) },
      credentials: "omit", signal: streamAbort.signal
    }).then(function (res) {
      if (!res.ok || !res.body) throw new Error("stream failed");
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      var buffer = "";
      function pump() {
        return reader.read().then(function (chunk) {
          if (chunk.done) { loadTranscript(); setTimeout(connectSse, 2000); return; }
          buffer += decoder.decode(chunk.value, { stream: true });
          var parts = buffer.split("\n\n");
          buffer = parts.pop() || "";
          parts.forEach(function (part) {
            var id = null, event = "message", data = "";
            part.split("\n").forEach(function (line) {
              if (line.indexOf("id:") === 0) id = Number(line.slice(3).trim());
              else if (line.indexOf("event:") === 0) event = line.slice(6).trim();
              else if (line.indexOf("data:") === 0) data += line.slice(5).trim();
            });
            if (typeof id === "number" && !isNaN(id)) lastEventId = id;
            if (!data) return;
            try { handleEvent(JSON.parse(data)); } catch (e) {}
          });
          return pump();
        });
      }
      return pump();
    }).catch(function () {
      if (!streamAbort || !streamAbort.signal.aborted) setTimeout(connectSse, 2000);
    });
  }
  function sessionTokenReady() { return Boolean(sessionId && token); }

  launcher.addEventListener("click", function () {
    opened = true;
    panel.setAttribute("data-open", "");
    input.focus();
    if (sessionId) { loadTranscript(); connectWebSocket(); return; }
    setStatus("Starting\u2026");
    config().then(function (data) {
      applyBranding(data.branding);
      if (!data.branding || !data.branding.title) title.textContent = data.propertyName || "Maintenance chat";
      if (data.branding && data.branding.welcomeMessage) add("tg-agent", data.branding.welcomeMessage);
      if (data.branding && data.branding.storage === "session") memoryOnly = false;
      restoreSession();
      if (sessionId) return null;
      return createSession();
    }).then(function () {
      setStatus("");
      connectWebSocket();
      loadTranscript();
    }).catch(function () { setStatus("Chat is unavailable right now."); });
  });
  close.addEventListener("click", function () { panel.removeAttribute("data-open"); launcher.focus(); });
  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var text = input.value.trim();
    if (!text) return;
    input.value = "";
    sendMessage(text);
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && panel.hasAttribute("data-open")) { panel.removeAttribute("data-open"); launcher.focus(); }
  });
})();`;
