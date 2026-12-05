// Injected into every tutorial page before the app runs. Headless Chromium draws no
// mouse pointer, so this draws one that follows the real input events, with a ripple
// on each press (orange for the right button) and a keycap for each key pressed.
// Everything here ignores the pointer, so the app's own hit testing is unaffected.
(() => {
  const css = `
    .tutorial-cursor, .tutorial-ripple, .tutorial-keys {
      position: fixed; pointer-events: none; z-index: 2147483647;
    }
    .tutorial-cursor { left: 0; top: 0; width: 22px; height: 22px; transform: translate(-100px, -100px); }
    .tutorial-cursor svg { filter: drop-shadow(0 1px 2px #0006); }
    .tutorial-ripple {
      width: 34px; height: 34px; margin: -17px 0 0 -17px; border-radius: 50%;
      border: 3px solid #2f7de1; animation: tutorial-ripple 450ms ease-out forwards;
    }
    .tutorial-ripple.right { border-color: #f08a24; }
    .tutorial-ripple.held { animation: none; opacity: .7; }
    @keyframes tutorial-ripple { from { transform: scale(.4); opacity: 1; } to { transform: scale(1.4); opacity: 0; } }
    .tutorial-keys { right: 24px; bottom: 24px; display: flex; gap: 6px; }
    .tutorial-keys kbd {
      font: 600 22px/1 -apple-system, "Segoe UI", sans-serif; color: #222;
      background: #fafafa; border: 1px solid #aaa; border-bottom-width: 3px; border-radius: 7px;
      padding: 8px 13px; box-shadow: 0 3px 10px #0003; transition: opacity 300ms;
    }
    .tutorial-document {
      position: fixed; inset: 0; z-index: 2147483646; display: flex; align-items: center;
      justify-content: center; background: #1f293380;
    }
    .tutorial-document > div {
      width: min(1100px, 90vw); max-height: 86vh; display: flex; flex-direction: column;
      background: #fff; border-radius: 8px; box-shadow: 0 12px 40px #0006; overflow: hidden;
    }
    .tutorial-document header {
      padding: 9px 16px; background: #eef1f4; border-bottom: 1px solid #d5dbe1;
      font: 600 14px -apple-system, "Segoe UI", sans-serif; color: #3e4c59;
    }
    .tutorial-document article {
      padding: 28px 40px; overflow: auto; outline: none; color: #1f2933;
      font: 15px/1.5 Georgia, serif;
    }`;
  const names = {
    " ": "Space",
    Meta: "⌘",
    Control: "Ctrl",
    Shift: "⇧",
    Alt: "⌥",
    Escape: "Esc",
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
    Enter: "↵",
    Tab: "Tab",
    Backspace: "⌫",
  };
  const install = () => {
    const root = document.documentElement;
    const style = document.createElement("style");
    style.textContent = css;
    const cursor = document.createElement("div");
    cursor.className = "tutorial-cursor";
    cursor.innerHTML =
      '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M2 1 L2 18 L6.5 14 L9.5 21 L12.5 19.8 L9.6 13 L16 13 Z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    const keys = document.createElement("div");
    keys.className = "tutorial-keys";
    root.append(style, cursor, keys);
    let held = null;
    const at = (e) =>
      (cursor.style.transform = `translate(${e.clientX - 2}px, ${e.clientY - 1}px)`);
    addEventListener("mousemove", at, true);
    addEventListener("pointermove", at, true);
    addEventListener(
      "mousedown",
      (e) => {
        at(e);
        const ripple = document.createElement("div");
        ripple.className = `tutorial-ripple ${e.button === 2 ? "right" : ""}`;
        ripple.style.left = `${e.clientX}px`;
        ripple.style.top = `${e.clientY}px`;
        root.append(ripple);
        setTimeout(() => ripple.remove(), 500);
        // A ring stays under the pointer while the button is held (drags).
        held?.remove();
        held = document.createElement("div");
        held.className = `tutorial-ripple held ${e.button === 2 ? "right" : ""}`;
        held.style.transform = "scale(.6)";
        root.append(held);
        const follow = (m) => {
          if (held) {
            held.style.left = `${m.clientX}px`;
            held.style.top = `${m.clientY}px`;
          }
        };
        follow(e);
        addEventListener("mousemove", follow, true);
        addEventListener(
          "mouseup",
          () => {
            held?.remove();
            held = null;
            removeEventListener("mousemove", follow, true);
          },
          { capture: true, once: true },
        );
      },
      true,
    );
    // Keys held together share a row; a key pressed on its own starts a new row, and a
    // pause clears it.
    let clear;
    const down = new Set();
    addEventListener("keyup", (e) => down.delete(e.key), true);
    addEventListener(
      "keydown",
      (e) => {
        if (e.repeat) {
          return;
        }
        if (!down.size) {
          keys.replaceChildren();
        }
        down.add(e.key);
        const label = names[e.key] ?? (e.key.length === 1 ? e.key.toUpperCase() : e.key);
        const shown = [...keys.children].map((k) => k.textContent);
        if (!shown.includes(label)) {
          const kbd = document.createElement("kbd");
          kbd.textContent = label;
          keys.append(kbd);
        }
        clearTimeout(clear);
        clear = setTimeout(() => keys.replaceChildren(), 1300);
      },
      true,
    );
    // The recorder sets the pointer's starting place without an input event.
    window.__tutorialCursor = (x, y) => at({ clientX: x, clientY: y });
    // A blank document over the app, focused for pasting into, to show what a copy holds.
    let sheet;
    window.__tutorialDocument = (title, zoom = 1) => {
      sheet = document.createElement("div");
      sheet.className = "tutorial-document";
      sheet.innerHTML = '<div><header></header><article contenteditable="true"></article></div>';
      sheet.querySelector("header").textContent = title;
      sheet.querySelector("article").style.zoom = zoom;
      root.append(sheet);
      sheet.querySelector("article").focus();
    };
    window.__tutorialDocumentFilled = () => !!sheet?.querySelector("article").innerHTML.trim();
    window.__tutorialDocumentClose = () => sheet?.remove();
  };
  if (document.documentElement) {
    install();
  } else {
    addEventListener("DOMContentLoaded", install, { once: true });
  }
})();
