/**
 * BrowseGPT popup: runs the agent in a loop of turns.
 *
 * Each turn: snapshot the page -> ask the server for one action -> run it in the
 * tab -> wait for the page to settle. The loop stops when the model says DONE,
 * the user presses Stop, or the turn budget runs out (then it asks to continue).
 *
 * @typedef {{ url: string, html: string }} BrowserContent
 * @typedef {{ action: "CLICK" | "NAVIGATE" | "ENTER_TEXT" | "DONE", id: number | null, value: string | null }} Action
 * @typedef {{ reason: string, step: string, action: Action }} Command
 */

// Store installs get an update_url in their manifest; unpacked dev builds don't.
const IS_DEV = !chrome.runtime.getManifest().update_url;
const SERVER_URL = IS_DEV ? "http://localhost:3000/command" : "https://api.browsegpt.ai/command";
const TURN_BUDGET = 10; // turns per Run before asking to continue
const STEP_MEMORY = 10; // how many recent steps the model sees

const VERBS = { CLICK: "click", ENTER_TEXT: "type", NAVIGATE: "go to", DONE: "done" };

const $ = (id) => document.getElementById(id);
const els = {
  composer: $("composer"),
  examples: $("examples"),
  objective: $("objective"),
  meta: $("composer-meta"),
  run: $("run"),
  step: $("step"),
  stop: $("stop"),
  clear: $("clear"),
  turns: $("turns"),
  turnsLabel: $("turns-label"),
  meter: $("meter"),
  feed: $("feed"),
  empty: $("empty"),
  snapshot: $("snapshot"),
  snapshotMeta: $("snapshot-meta"),
  snapshotUrl: $("snapshot-url"),
  snapshotCode: $("snapshot-code"),
};

const state = {
  objective: "",
  /** @type {string[]} */
  steps: [],
  turn: 0, // turns taken for this objective
  limit: 0, // turn number the current run stops at
  running: false,
  stopRequested: false,
  clearRequested: false, // Clear pressed mid-run: wipe once the current turn ends
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---- DOM helpers ------------------------------------------------------- */

const h = (tag, cls, text) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
};

const icon = (name) => {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.appendChild(use);
  return svg;
};

const GLYPHS = { done: "check", error: "x", paused: "pause" };

const setStatus = (statusEl, s) => {
  statusEl.dataset.state = s;
  statusEl.replaceChildren(...(GLYPHS[s] ? [icon(GLYPHS[s])] : []));
};

const status = (s) => {
  const el = h("span", "ui-status");
  setStatus(el, s);
  return el;
};

/* ---- Chrome plumbing --------------------------------------------------- */

// background.js opens this window with ?tabId= for the tab the user was on.
const getTargetTab = async () => {
  const tabId = Number(new URLSearchParams(location.search).get("tabId"));
  try {
    if (tabId) return await chrome.tabs.get(tabId);
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: false });
    return tab || null;
  } catch (e) {
    console.error(e);
    return null;
  }
};

/** The content script may be mid-reload after a navigation, so retry briefly. */
const getBrowserContent = async (tabId) => {
  let lastError;
  for (let i = 0; i < 12; i++) {
    try {
      /** @type {BrowserContent} */
      const content = await chrome.tabs.sendMessage(tabId, { message: "get_browser_content" });
      if (content) return content;
    } catch (e) {
      lastError = e;
    }
    await wait(400);
  }
  throw lastError || new Error("Could not read the page.");
};

const waitForTabLoad = async (tabId, timeout = 15000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete") return;
    await wait(250);
  }
};

const runInTab = async (tabId, commandJson) => {
  try {
    await chrome.tabs.sendMessage(tabId, { message: "run_command", command: commandJson });
  } catch (e) {
    // A click or NAVIGATE that unloads the page closes the message channel. That's fine.
    if (!/message port closed|Receiving end does not exist/i.test(e.message)) throw e;
  }
  // Give clicks a moment to start a navigation or re-render, then wait for it.
  await wait(700);
  await waitForTabLoad(tabId);
  await wait(300);
};

const askModel = async ({ url, html }) => {
  const res = await fetch(SERVER_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      version: "2.0",
      objective: state.objective,
      previousSteps: state.steps.slice(-STEP_MEMORY),
      url: url.substring(0, 50),
      html,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Server error ${res.status}`);
  /** @type {Command} */
  const command = JSON.parse(data.command);
  return { command, raw: data.command };
};

const lineById = (id, html) => {
  if (id === null || id === undefined) return "";
  const line = html.split("\n").find((l) => l.trimStart().startsWith(`${id} `));
  return line ? line.trim() : "";
};

const friendlyError = (e) => {
  const msg = e?.message || String(e);
  if (/Could not establish connection|Receiving end does not exist/.test(msg)) {
    return "BrowseGPT can't run on this page. Chrome blocks extensions on pages like chrome:// and the Web Store. Switch the tab to a normal website, reload it, and try again.";
  }
  if (/Failed to fetch/.test(msg)) return `Couldn't reach the server at ${SERVER_URL}. Is it running?`;
  return msg;
};

/* ---- Rendering --------------------------------------------------------- */

const renderMeter = (active) => {
  const batchStart = Math.max(0, state.limit - TURN_BUDGET);
  const used = state.turn - batchStart;
  const segs = [];
  for (let i = 0; i < TURN_BUDGET; i++) {
    const seg = document.createElement("i");
    if (i < used) seg.dataset.on = i === TURN_BUDGET - 1 ? "warn" : "";
    else if (i === used && active) seg.dataset.on = "current";
    segs.push(seg);
  }
  els.meter.replaceChildren(...segs);
  const shown = Math.min(state.turn + (active ? 1 : 0), state.limit);
  els.turnsLabel.textContent = `Turn ${shown} of ${state.limit}`;
  els.turns.hidden = state.turn === 0 && !active;
};

const setRunning = (running) => {
  state.running = running;
  els.composer.toggleAttribute("data-disabled", running);
  els.objective.disabled = running;
  els.run.hidden = running;
  els.step.hidden = running;
  els.stop.hidden = !running;
  els.examples.hidden = running;
  if (running) UI.menu.set(els.examples, false);
  els.stop.disabled = false;
  els.stop.querySelector("span").textContent = "Stop";
  els.clear.hidden = state.turn === 0 && !running && !els.feed.querySelector(".ui-card, .ui-notice");
  if (running) {
    els.meta.textContent = "Working…";
  } else {
    els.meta.replaceChildren(h("span", "ui-kbd", "↵"), document.createTextNode(" to run"));
    els.objective.focus();
  }
};

const notice = (kind, title, body, actions = []) => {
  const n = h("div", `ui-notice ui-notice--${kind}`);
  n.setAttribute("role", kind === "danger" ? "alert" : "status");
  n.appendChild(icon({ success: "check", warning: "pause", danger: "x" }[kind] || "info"));
  const b = h("div", "ui-notice__body");
  b.append(h("span", "ui-notice__title", title), document.createTextNode(body));
  if (actions.length) {
    const row = h("div", "ui-notice__actions");
    row.append(...actions);
    b.appendChild(row);
  }
  n.appendChild(b);
  els.feed.appendChild(n);
  n.scrollIntoView({ block: "nearest", behavior: "smooth" });
  return n;
};

const button = (label, variant, onClick) => {
  const b = h("button", `ui-btn ui-btn--sm${variant ? ` ui-btn--${variant}` : ""}`, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
};

/** A collapsible card for one turn. Returns handles to fill it in as the turn progresses. */
const createTurnCard = (n) => {
  const card = h("section", "ui-card");
  card.setAttribute("data-ui-collapsible", "");
  card.setAttribute("data-open", "");
  card.dataset.state = "running";

  const head = h("button", "ui-card__head");
  head.type = "button";
  head.setAttribute("data-ui-toggle", "");
  const headStatus = status("running");
  const title = h("span", "ui-card__title", "Thinking…");
  const meta = h("span", "ui-card__meta", `Turn ${n}`);
  const chevron = icon("chevron");
  chevron.classList.add("ui-chevron");
  head.append(headStatus, title, meta, chevron);

  const collapse = h("div", "ui-collapse");
  const inner = h("div");
  const body = h("div", "ui-card__body");
  const steps = h("ol", "ui-steps");
  body.appendChild(steps);
  inner.appendChild(body);
  collapse.appendChild(inner);
  card.append(head, collapse);

  // Fold earlier turns so the newest has room.
  els.feed.querySelectorAll(".ui-card[data-open]").forEach((c) => UI.collapsible.set(c, false));
  els.feed.appendChild(card);
  UI.collapsible.init(card);

  const addStep = (s, content) => {
    const li = h("li", "ui-step");
    const st = status(s);
    const b = h("div", "ui-step__body");
    b.appendChild(content);
    li.append(st, b);
    steps.appendChild(li);
    li.scrollIntoView({ block: "nearest", behavior: "smooth" });
    return { li, st, body: b };
  };

  // Shimmer while the model thinks.
  const sk = h("div", "ui-skeleton-group");
  sk.setAttribute("aria-busy", "true");
  sk.setAttribute("aria-label", "Thinking");
  for (let i = 0; i < 3; i++) sk.appendChild(h("span", "ui-skeleton ui-skeleton--text"));
  const thinking = addStep("running", sk);

  const started = performance.now();
  const elapsed = () => `${((performance.now() - started) / 1000).toFixed(1)}s`;

  return {
    card,
    think(reason, step) {
      title.textContent = step;
      card.querySelector(".ui-card__head").title = step;
      thinking.body.replaceChildren(h("p", "ui-message", reason));
      setStatus(thinking.st, "done");
    },
    tool(verb, args) {
      const row = h("div", "ui-tool");
      const result = h("span", "ui-tool__result", "…");
      row.append(h("span", "ui-tool__name", verb), h("span", "ui-tool__args", args || "—"), result);
      const step = addStep("running", row);
      return (s, text) => {
        row.dataset.state = s;
        result.textContent = text;
        setStatus(step.st, s);
      };
    },
    finish(s, metaText) {
      card.dataset.state = s;
      setStatus(headStatus, s);
      meta.textContent = metaText ?? `Turn ${n} · ${elapsed()}`;
      if (s !== "done") {
        // Anything still spinning in this card ended with the turn.
        card.querySelectorAll('.ui-status[data-state="running"]').forEach((st) => setStatus(st, s));
        card.querySelectorAll(".ui-tool:not([data-state])").forEach((row) => {
          row.dataset.state = s;
          row.querySelector(".ui-tool__result").textContent = s === "error" ? "failed" : "stopped";
        });
      }
    },
  };
};

const renderSnapshot = (url, html, targetId) => {
  const lines = html.split("\n").filter(Boolean);
  const frag = document.createDocumentFragment();
  for (const line of lines) {
    const m = line.match(/^(\s*)(\d+) (\S+)(?: (.*))?$/);
    const row = h("span", "ui-line");
    if (m) {
      const [, pad, id, tag, text] = m;
      if (Number(id) === targetId) row.classList.add("ui-line--hl");
      row.append(pad, h("span", "tok-num", id), " ", h("span", "tok-tag", tag));
      if (text) row.append(" ", h("span", "tok-soft", text));
    } else {
      row.textContent = line;
    }
    frag.appendChild(row);
  }
  els.snapshotCode.replaceChildren(frag);
  els.snapshotUrl.textContent = url;
  els.snapshotMeta.textContent = `${lines.length} lines`;
  els.snapshot.hidden = false;
};

/* ---- The loop ---------------------------------------------------------- */

/** @returns {Promise<"continue" | "done">} */
const runTurn = async (tab) => {
  const n = state.turn + 1;
  renderMeter(true);
  const turn = createTurnCard(n);

  try {
    const content = await getBrowserContent(tab.id);
    renderSnapshot(content.url, content.html, null);

    const { command, raw } = await askModel(content);
    const { action, id, value } = command.action;
    state.turn = n;
    turn.think(command.reason, command.step);
    renderSnapshot(content.url, content.html, id);

    if (action === "DONE") {
      turn.finish("done");
      renderMeter(false);
      notice("success", "Done", command.reason);
      return "done";
    }

    const target = action === "NAVIGATE" ? value : [lineById(id, content.html), value && `“${value}”`].filter(Boolean).join("  ");
    const settle = turn.tool(VERBS[action] || action.toLowerCase(), target);
    state.steps.push(command.step);
    await runInTab(tab.id, raw);
    settle("done", "ok");
    turn.finish("done");
    renderMeter(false);
    return "continue";
  } catch (e) {
    state.turn = Math.max(state.turn, n);
    turn.finish("error", `Turn ${n} · failed`);
    renderMeter(false);
    throw e;
  }
};

const run = async ({ turns }) => {
  if (state.running) return;
  const objective = els.objective.value.trim();
  if (!objective) {
    els.objective.focus();
    return;
  }

  UI.button.setLoading(els.run, true);
  const tab = await getTargetTab();
  UI.button.setLoading(els.run, false);
  if (!tab) {
    notice("danger", "No tab", "BrowseGPT couldn't find the tab to work in. Close this window and open BrowseGPT again from the page you want.");
    return;
  }

  // A new objective starts a fresh task.
  if (objective !== state.objective) {
    reset({ keepObjective: true });
    state.objective = objective;
  }

  els.feed.querySelectorAll(".ui-notice").forEach((n) => n.remove());
  els.empty?.remove();
  state.stopRequested = false;
  state.limit = state.turn + turns;

  setRunning(true);

  try {
    while (state.turn < state.limit) {
      if (state.stopRequested) {
        notice("info", "Stopped", `Stopped after ${state.turn} turn${state.turn === 1 ? "" : "s"}. Press Run to pick up where it left off.`);
        return;
      }
      const result = await runTurn(tab);
      if (result === "done") return;
    }
    if (turns > 1) {
      notice("warning", `Paused after ${state.turn} turns`, `The task isn't finished yet. Keep going for up to ${TURN_BUDGET} more turns?`, [
        button("Continue", "", () => run({ turns: TURN_BUDGET })),
        button("Stop here", "ghost", (e) => e.target.closest(".ui-notice").remove()),
      ]);
    }
  } catch (e) {
    console.error(e);
    notice("danger", "Something went wrong", friendlyError(e));
  } finally {
    setRunning(false);
    if (state.clearRequested) clearAll();
  }
};

const reset = ({ keepObjective = false } = {}) => {
  state.steps = [];
  state.turn = 0;
  state.limit = TURN_BUDGET;
  if (!keepObjective) state.objective = "";
  els.feed.replaceChildren();
  els.snapshot.hidden = true;
  els.clear.hidden = true;
  els.clear.disabled = false;
  renderMeter(false); // back to "Turn 0", meter hidden
  getTargetTab().then((tab) => tab && chrome.tabs.sendMessage(tab.id, { message: "clear_history" }).catch(() => {}));
};

/* ---- Wiring ------------------------------------------------------------ */

els.composer.addEventListener("submit", (e) => {
  e.preventDefault();
  run({ turns: TURN_BUDGET });
});

els.objective.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!e.repeat) els.composer.requestSubmit();
  }
});

els.step.addEventListener("click", () => run({ turns: 1 }));

// Picking an example fills the box; the user still presses Run.
els.examples.addEventListener("ui:select", (e) => {
  els.objective.value = e.detail.value;
  UI.autogrow(els.objective);
  els.objective.focus();
  els.objective.setSelectionRange(els.objective.value.length, els.objective.value.length);
});

els.stop.addEventListener("click", () => {
  state.stopRequested = true;
  els.stop.disabled = true;
  els.stop.querySelector("span").textContent = "Stopping…";
});

const clearAll = () => {
  state.clearRequested = false;
  reset();
  els.objective.value = "";
  UI.autogrow(els.objective);
  els.feed.appendChild(els.empty);
  els.objective.focus();
};

els.clear.addEventListener("click", () => {
  if (state.running) {
    // Let the in-flight turn finish, then wipe.
    state.clearRequested = true;
    state.stopRequested = true;
    els.clear.disabled = true;
    return;
  }
  clearAll();
});

els.objective.focus();
