// 設定画面の「興味のある話題」(#86)。興味のある語と隠す話題を、押したらすぐ /api/preferences に保存する。
"use strict";

function startPreferences() {
  const section = document.getElementById("preferences");
  if (!section) {
    return;
  }
  const lists = { interest: document.getElementById("interest-list"), mute: document.getElementById("mute-list") };
  const errorNode = document.getElementById("preferences-error");

  function showError(message) {
    errorNode.textContent = message;
    errorNode.hidden = !message;
  }

  function render(preferences) {
    for (const kind of ["interest", "mute"]) {
      const words = preferences[kind] || [];
      if (words.length === 0) {
        const empty = document.createElement("li");
        empty.className = "chip-empty";
        empty.textContent = "まだありません";
        lists[kind].replaceChildren(empty);
        continue;
      }
      lists[kind].replaceChildren(
        ...words.map((word) => {
          const item = document.createElement("li");
          item.className = "chip";
          const text = document.createElement("span");
          text.textContent = word;
          const remove = document.createElement("button");
          remove.type = "button";
          remove.className = "chip-remove";
          remove.setAttribute("aria-label", `「${word}」を外す`);
          remove.title = `「${word}」を外す`;
          remove.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-close"></use></svg>';
          remove.addEventListener("click", () => send("DELETE", kind, word));
          item.append(text, remove);
          return item;
        }),
      );
    }
  }

  async function send(method, kind, word) {
    showError("");
    try {
      const response = await fetch("/api/preferences", {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind, word }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(body.detail || "保存できませんでした");
      }
      render(body.preferences);
      return true;
    } catch (error) {
      showError(error instanceof Error ? error.message : "保存できませんでした");
      return false;
    }
  }

  section.querySelectorAll("form.chip-add").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const input = form.querySelector("input");
      const word = input.value.trim();
      if (word && (await send("POST", form.dataset.kind, word))) {
        input.value = "";
      }
    });
  });

  fetch("/api/preferences", { cache: "no-store" })
    .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
    .then((body) => render(body.preferences))
    .catch(() => showError("読み込めませんでした。開き直してください。"));
}

if (typeof window !== "undefined") {
  document.addEventListener("DOMContentLoaded", startPreferences);
}
