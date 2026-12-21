import { createApp, h } from "/node_modules/vue/dist/vue.runtime.esm-browser.prod.js";

const SERVER_URL = "http://localhost:3000/command";
const MAX_STEPS = 20;
// How many recent steps the model sees as previousSteps.
const STEP_MEMORY = 10;

const ACTION_LABELS = {
  CLICK: "Click",
  ENTER_TEXT: "Type",
  NAVIGATE: "Go to",
  DONE: "Done",
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// background.js opens this window with ?tabId= for the tab the user was on.
const getTargetTab = async () => {
  const tabId = Number(new URLSearchParams(location.search).get("tabId"));
  try {
    if (tabId) {
      return await chrome.tabs.get(tabId);
    }
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: false });
    return tab || null;
  } catch (e) {
    console.error(e);
    return null;
  }
};

const waitForTabLoad = async (tabId, timeout = 15000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete") {
      return;
    }
    await wait(250);
  }
};

const getLineById = (id, html) => {
  if (id === null || id === undefined) {
    return "";
  }
  const line = html.split("\n").find((l) => l.trimStart().startsWith(`${id} `));
  return line ? line.trim().replace(/^\d+\s+/, "") : "";
};

const friendlyError = (e) => {
  if (e.message.includes("Could not establish connection") || e.message.includes("Receiving end does not exist")) {
    return "BrowseGPT can't run on this page (Chrome blocks extensions on pages like chrome:// and the Web Store). Switch the tab to a normal website and try again.";
  }
  if (e.message.includes("Failed to fetch")) {
    return `Couldn't reach the server at ${SERVER_URL}. Is it running?`;
  }
  return e.message;
};

const App = {
  name: "App",
  data() {
    return {
      objective: "",
      steps: [],
      status: "idle", // idle | thinking | acting | loading
      stopRequested: false,
      error: "",
      doneReason: "",
      html: "",
    };
  },
  computed: {
    busy() {
      return this.status !== "idle";
    },
    statusText() {
      const n = this.steps.length + 1;
      return {
        thinking: `Step ${n}: deciding what to do…`,
        acting: `Step ${n}: acting on the page…`,
        loading: "Waiting for the page to load…",
      }[this.status];
    },
  },
  methods: {
    // Runs one model step. Returns the command, or null if the run should stop.
    async step(tab) {
      this.status = "thinking";
      const { url, html } = await chrome.tabs.sendMessage(tab.id, { message: "get_browser_content" });
      this.html = html;

      const res = await fetch(SERVER_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          version: "2.0",
          previousSteps: this.steps.slice(-STEP_MEMORY).map((s) => s.step),
          url: url.substring(0, 50),
          html,
          objective: this.objective,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || `Server error ${res.status}`);
      }
      const command = JSON.parse(body.command);
      command.action.el = getLineById(command.action.id, html);
      this.steps.push(command);

      if (command.action.action === "DONE") {
        this.doneReason = command.reason;
        return null;
      }

      this.status = "acting";
      // Resolves once the action finishes. Rejects if the page navigates away first, which is fine.
      await chrome.tabs
        .sendMessage(tab.id, { message: "run_command", command: body.command })
        .catch(() => {});

      this.status = "loading";
      await wait(800);
      await waitForTabLoad(tab.id);
      await wait(400);
      return command;
    },

    async run({ once = false } = {}) {
      const objective = this.objective.trim();
      if (!objective || this.busy) {
        return;
      }
      this.error = "";
      this.doneReason = "";
      this.stopRequested = false;

      const tab = await getTargetTab();
      if (!tab) {
        this.error = "BrowseGPT couldn't find the tab to control. Close this window and click the extension icon again from the tab you want to automate.";
        return;
      }

      try {
        for (let i = 0; i < (once ? 1 : MAX_STEPS); i++) {
          const command = await this.step(tab);
          if (!command || this.stopRequested) {
            break;
          }
          if (!once && i === MAX_STEPS - 1) {
            this.error = `Stopped after ${MAX_STEPS} steps. Press Run to keep going.`;
          }
        }
      } catch (e) {
        console.error(e);
        this.error = friendlyError(e);
      } finally {
        this.status = "idle";
      }
    },

    stop() {
      this.stopRequested = true;
    },

    async clearHistory() {
      this.steps = [];
      this.error = "";
      this.doneReason = "";
      this.html = "";
      const tab = await getTargetTab();
      if (tab) {
        chrome.tabs.sendMessage(tab.id, { message: "clear_history" }).catch(() => {});
      }
    },

    onKeydown(e) {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.run();
      }
    },
  },

  render() {
    const stepItems = this.steps
      .map((command, i) => {
        const { action, id, value, el } = command.action;
        const target = action === "NAVIGATE" ? value : action === "ENTER_TEXT" ? `“${value}” → ${el}` : el;
        return h("li", { class: "step", key: i }, [
          h("div", { class: "step-head" }, [
            h("span", { class: "step-num" }, `${i + 1}`),
            h("span", { class: `badge badge-${action.toLowerCase()}` }, ACTION_LABELS[action] || action),
            h("span", { class: "step-title" }, command.step),
          ]),
          target && h("div", { class: "step-target", title: id !== null ? `Element ${id}` : "" }, target),
          // A DONE step's reason is already shown in the notice above.
          action !== "DONE" && h("div", { class: "step-reason" }, command.reason),
        ]);
      })
      .reverse();

    return h("div", {}, [
      h("div", { id: "header" }, [h("img", { alt: "BrowseGPT", src: "logo.png", width: "140" })]),
      h("main", { class: "main" }, [
        h("form", { id: "objective-form", onSubmit: (e) => { e.preventDefault(); this.run(); } }, [
          h("label", { for: "objective" }, "What should BrowseGPT do?"),
          h("textarea", {
            id: "objective",
            rows: 3,
            placeholder: "e.g. Find a table for 4 at Bistro Vida in Menlo Park at 7pm",
            value: this.objective,
            disabled: this.busy,
            autofocus: true,
            onInput: (e) => (this.objective = e.target.value),
            onKeydown: this.onKeydown,
          }),
          h("div", { class: "actions" }, [
            this.busy
              ? h("button", { type: "button", class: "btn btn-danger", onClick: this.stop, disabled: this.stopRequested }, this.stopRequested ? "Stopping…" : "Stop")
              : h("button", { type: "submit", class: "btn", disabled: !this.objective.trim() }, "Run"),
            h("button", { type: "button", class: "btn btn-secondary", onClick: () => this.run({ once: true }), disabled: this.busy || !this.objective.trim(), title: "Take a single step" }, "Step"),
            this.busy && h("span", { class: "status" }, [h("span", { class: "spinner" }), this.statusText]),
          ]),
        ]),

        this.error && h("div", { class: "notice notice-error", role: "alert" }, this.error),
        this.doneReason && h("div", { class: "notice notice-done" }, [h("strong", {}, "Done. "), this.doneReason]),

        h("div", { class: "section-head" }, [
          h("h3", {}, `Steps${this.steps.length ? ` (${this.steps.length})` : ""}`),
          this.steps.length > 0 && !this.busy && h("a", { href: "#", class: "link", onClick: (e) => { e.preventDefault(); this.clearHistory(); } }, "Clear"),
        ]),
        this.steps.length
          ? h("ol", { class: "steps" }, stepItems)
          : h("p", { class: "empty" }, "No steps yet. Describe a task above and press Run. Step takes one action at a time."),

        this.html && h("details", { class: "snapshot" }, [
          h("summary", {}, "What the model saw on the last step"),
          h("pre", {}, this.html),
        ]),
      ]),
    ]);
  },
};

createApp(App).mount("#app");
