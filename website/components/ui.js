/*
 * BrowseGPT UI — behaviour for the few components that need it.
 * Classic script (works from file:// and inside the extension). Exposes window.UI.
 *
 *   UI.init(root?)                       wire up everything under root (runs on load)
 *   UI.collapsible.set(el, open)         open/close a [data-ui-collapsible]
 *   UI.collapsible.toggle(el)
 *   UI.button.setLoading(btn, loading)   swap a button's label for a spinner
 *   UI.menu.set(el, open)                open/close a [data-ui-menu]
 *   UI.autogrow(textarea)                grow a textarea with its content
 *   UI.copy(text) -> Promise<boolean>
 *
 * Markup hooks
 *   [data-ui-collapsible]  card root; add data-open to start expanded
 *     [data-ui-toggle]     the header button inside it
 *     .ui-collapse         the animated region (direct child of the card)
 *   [data-ui-copy="#id"]   copies the text of #id (or the nearest .ui-code pre)
 *   [data-ui-autogrow]     on a textarea
 *   [data-ui-menu]         dropdown root; [data-ui-menu-trigger] button + .ui-menu__list
 *                          items are .ui-menu__item; fires "ui:select" { value, item }
 */
(function () {
  "use strict";

  let uid = 0;
  const nextId = (prefix) => `${prefix}-${++uid}`;

  /* Collapsible ------------------------------------------------------------ */

  const collapsible = {
    set(el, open) {
      const toggle = el.querySelector(":scope > [data-ui-toggle]");
      const region = el.querySelector(":scope > .ui-collapse");
      el.toggleAttribute("data-open", open);
      if (toggle) toggle.setAttribute("aria-expanded", String(open));
      if (region) region.inert = !open; // keep hidden content out of the tab order
      el.dispatchEvent(new CustomEvent("ui:toggle", { detail: { open }, bubbles: true }));
    },
    toggle(el) {
      collapsible.set(el, !el.hasAttribute("data-open"));
    },
    init(el) {
      if (el.__uiCollapsible) return;
      el.__uiCollapsible = true;
      const toggle = el.querySelector(":scope > [data-ui-toggle]");
      const region = el.querySelector(":scope > .ui-collapse");
      if (toggle && region) {
        region.id = region.id || nextId("ui-collapse");
        toggle.setAttribute("aria-controls", region.id);
      }
      collapsible.set(el, el.hasAttribute("data-open"));
      toggle?.addEventListener("click", () => collapsible.toggle(el));
    },
  };

  /* Button ----------------------------------------------------------------- */

  const SPINNER = '<span class="ui-spinner" aria-hidden="true"></span>';

  const button = {
    /** Wrap loose button content in .ui-btn__label and add a spinner slot. */
    prepare(btn) {
      if (btn.querySelector(":scope > .ui-btn__label")) return;
      const label = document.createElement("span");
      label.className = "ui-btn__label";
      while (btn.firstChild) label.appendChild(btn.firstChild);
      btn.appendChild(label);
      btn.insertAdjacentHTML("beforeend", SPINNER);
    },
    setLoading(btn, loading) {
      button.prepare(btn);
      if (loading) {
        btn.setAttribute("aria-busy", "true");
      } else {
        btn.removeAttribute("aria-busy");
      }
    },
  };

  /* Clipboard -------------------------------------------------------------- */

  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // file:// and some extension contexts block the async API.
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    }
  };

  const initCopy = (btn) => {
    if (btn.__uiCopy) return;
    btn.__uiCopy = true;
    button.prepare(btn);
    btn.addEventListener("click", async () => {
      const sel = btn.getAttribute("data-ui-copy");
      const target = sel ? document.querySelector(sel) : btn.closest(".ui-code")?.querySelector("pre");
      if (!target) return;
      const label = btn.querySelector(".ui-btn__label");
      const original = label.innerHTML;
      const ok = await copy(target.innerText);
      label.textContent = ok ? "Copied" : "Copy failed";
      clearTimeout(btn.__uiCopyTimer);
      btn.__uiCopyTimer = setTimeout(() => (label.innerHTML = original), 1400);
    });
  };

  /* Autogrow --------------------------------------------------------------- */

  const autogrow = (ta) => {
    const fit = () => {
      ta.style.height = "auto";
      ta.style.height = `${ta.scrollHeight}px`;
    };
    if (!ta.__uiAutogrow) {
      ta.__uiAutogrow = true;
      ta.addEventListener("input", fit);
    }
    fit();
  };


  /* Menu ------------------------------------------------------------------- */

  const openMenus = new Set();

  const menu = {
    items(el) {
      return [...el.querySelectorAll(".ui-menu__item:not([disabled])")];
    },
    set(el, open, { focus = "first" } = {}) {
      const trigger = el.querySelector("[data-ui-menu-trigger]");
      const list = el.querySelector(".ui-menu__list");
      el.toggleAttribute("data-open", open);
      trigger?.setAttribute("aria-expanded", String(open));
      if (list) list.inert = !open;
      if (open) {
        openMenus.forEach((m) => m !== el && menu.set(m, false, { focus: null }));
        openMenus.add(el);
        if (focus === "first") menu.items(el)[0]?.focus();
        if (focus === "last") menu.items(el).at(-1)?.focus();
      } else {
        openMenus.delete(el);
        if (focus === "trigger") trigger?.focus();
      }
    },
    init(el) {
      if (el.__uiMenu) return;
      el.__uiMenu = true;
      const trigger = el.querySelector("[data-ui-menu-trigger]");
      const list = el.querySelector(".ui-menu__list");
      if (!trigger || !list) return;
      list.id = list.id || nextId("ui-menu");
      list.setAttribute("role", "menu");
      trigger.setAttribute("aria-haspopup", "menu");
      trigger.setAttribute("aria-controls", list.id);
      menu.items(el).forEach((item) => {
        item.setAttribute("role", "menuitem");
        item.tabIndex = -1;
        if (!item.type) item.type = "button";
      });
      menu.set(el, false, { focus: null });

      trigger.addEventListener("click", () => menu.set(el, !el.hasAttribute("data-open")));
      trigger.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          menu.set(el, true, { focus: e.key === "ArrowDown" ? "first" : "last" });
        }
      });
      list.addEventListener("keydown", (e) => {
        const items = menu.items(el);
        const i = items.indexOf(document.activeElement);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const step = e.key === "ArrowDown" ? 1 : -1;
          items[(i + step + items.length) % items.length]?.focus();
        } else if (e.key === "Home" || e.key === "End") {
          e.preventDefault();
          (e.key === "Home" ? items[0] : items.at(-1))?.focus();
        } else if (e.key === "Escape") {
          e.preventDefault();
          menu.set(el, false, { focus: "trigger" });
        } else if (e.key === "Tab") {
          menu.set(el, false, { focus: null });
        }
      });
      list.addEventListener("click", (e) => {
        const item = e.target.closest(".ui-menu__item");
        if (!item || item.disabled) return;
        menu.set(el, false, { focus: null });
        el.dispatchEvent(new CustomEvent("ui:select", { detail: { value: item.dataset.value ?? item.textContent.trim(), item }, bubbles: true }));
      });
    },
  };

  document.addEventListener("pointerdown", (e) => {
    openMenus.forEach((m) => !m.contains(e.target) && menu.set(m, false, { focus: null }));
  });

  /* Init ------------------------------------------------------------------- */

  const init = (root = document) => {
    root.querySelectorAll("[data-ui-collapsible]").forEach(collapsible.init);
    root.querySelectorAll("[data-ui-copy]").forEach(initCopy);
    root.querySelectorAll("[data-ui-autogrow]").forEach(autogrow);
    root.querySelectorAll("[data-ui-menu]").forEach(menu.init);
    root.querySelectorAll(".ui-btn[data-ui-loading]").forEach(button.prepare);
  };

  window.UI = { init, collapsible, button, menu, autogrow, copy };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => init());
  } else {
    init();
  }
})();
