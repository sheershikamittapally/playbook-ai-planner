// Playbook front end: sign-in, API calls, and screens.

"use strict";

/**
 * Generate a cryptographically random code_verifier (43–128 chars, URL-safe).
 * We use 96 random bytes → 128 base64url chars, well within the RFC limit.
 */
function generateCodeVerifier() {
  const bytes = crypto.getRandomValues(new Uint8Array(96));
  return base64urlEncode(bytes);
}

async function sha256(plain) {
  const encoder = new TextEncoder();
  const data = encoder.encode(plain);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

function base64urlEncode(buffer) {
  let str = "";
  for (const byte of buffer) {
    str += String.fromCharCode(byte);
  }
  return btoa(str)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Derive code_challenge from code_verifier (S256 method). */
async function computeCodeChallenge(verifier) {
  const digest = await sha256(verifier);
  return base64urlEncode(digest);
}

const LS_ID_TOKEN      = "pb_id_token";
const LS_REFRESH_TOKEN = "pb_refresh_token";
const LS_VERIFIER      = "pb_code_verifier";   // temp; cleared after exchange

function saveTokens(id_token, refresh_token) {
  // Never log these.
  localStorage.setItem(LS_ID_TOKEN, id_token);
  if (refresh_token) {
    localStorage.setItem(LS_REFRESH_TOKEN, refresh_token);
  }
}

function getIdToken()      { return localStorage.getItem(LS_ID_TOKEN); }
function getRefreshToken() { return localStorage.getItem(LS_REFRESH_TOKEN); }

function clearTokens() {
  localStorage.removeItem(LS_ID_TOKEN);
  localStorage.removeItem(LS_REFRESH_TOKEN);
  localStorage.removeItem(LS_VERIFIER);
}

const REDIRECT_URI = window.location.origin + "/";

async function startSignIn() {
  const verifier   = generateCodeVerifier();
  const challenge  = await computeCodeChallenge(verifier);

  // Persist the verifier so we can send it on the callback.
  sessionStorage.setItem(LS_VERIFIER, verifier);

  const params = new URLSearchParams({
    response_type:         "code",
    client_id:             CLIENT_ID,
    redirect_uri:          REDIRECT_URI,
    scope:                 "openid email profile",
    identity_provider:     "Google",
    code_challenge:        challenge,
    code_challenge_method: "S256",
  });

  window.location.href = COGNITO_DOMAIN + "/oauth2/authorize?" + params.toString();
}

async function handleCallback(code) {
  const verifier = sessionStorage.getItem(LS_VERIFIER);
  sessionStorage.removeItem(LS_VERIFIER);

  if (!verifier) {
    return false;
  }

  const body = new URLSearchParams({
    grant_type:    "authorization_code",
    client_id:     CLIENT_ID,
    code:          code,
    redirect_uri:  REDIRECT_URI,
    code_verifier: verifier,
  });

  try {
    const res = await fetch(COGNITO_DOMAIN + "/oauth2/token", {
      method:  "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body:    body.toString(),
    });
    if (!res.ok) return false;
    const data = await res.json();
    saveTokens(data.id_token, data.refresh_token);

    // Remove ?code=… from the address bar without a page reload.
    const clean = window.location.pathname;
    history.replaceState(null, "", clean);
    return true;
  } catch {
    return false;
  }
}

async function refreshTokens() {
  const refresh = getRefreshToken();
  if (!refresh) return false;

  const body = new URLSearchParams({
    grant_type:    "refresh_token",
    client_id:     CLIENT_ID,
    refresh_token: refresh,
  });

  try {
    const res = await fetch(COGNITO_DOMAIN + "/oauth2/token", {
      method:  "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body:    body.toString(),
    });
    if (!res.ok) return false;
    const data = await res.json();
    // Cognito only returns id_token and access_token on refresh; refresh_token unchanged.
    saveTokens(data.id_token, null);
    return true;
  } catch {
    return false;
  }
}

function signOut() {
  clearTokens();
  const params = new URLSearchParams({
    client_id:   CLIENT_ID,
    logout_uri:  REDIRECT_URI,
  });
  window.location.href = COGNITO_DOMAIN + "/logout?" + params.toString();
}

async function apiFetch(path, options = {}) {
  const makeRequest = (token) => {
    const headers = {
      "Content-Type": "application/json",
      "Authorization": token,
      ...(options.headers || {}),
    };
    return fetch(API_URL + path, { ...options, headers });
  };

  let token = getIdToken();
  if (!token) {
    signOut();
    throw new Error("Not authenticated");
  }

  let res = await makeRequest(token);

  if (res.status === 401) {
    const refreshed = await refreshTokens();
    if (!refreshed) {
      signOut();
      throw new Error("Session expired");
    }
    token = getIdToken();
    res = await makeRequest(token);
  }

  return res;
}

const SCREEN_IDS = ["setup", "today", "week", "add", "overdue"];

function showScreen(name) {
  for (const id of SCREEN_IDS) {
    const el = document.getElementById("screen-" + id);
    if (el) el.hidden = (id !== name);
  }

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.screen === name);
  });

  if      (name === "today")   renderToday();
  else if (name === "week")    renderWeek();
  else if (name === "overdue") renderOverdue();
  else if (name === "add")     prepareAddForm();
}

async function renderToday() {
  const container = document.getElementById("today-content");
  container.textContent = "Loading…";

  try {
    const res  = await apiFetch("/plan/today");
    const data = await res.json();

    if (!res.ok) {
      showError(container, data.message || "Could not load today's plan.");
      return;
    }

    const heading = document.getElementById("today-heading");
    heading.textContent = "Today's Lineup · " + formatDate(data.date);

    container.textContent = "";

    if (!data.blocks || data.blocks.length === 0) {
      container.appendChild(emptyState("No Drills Today. Rest Up!"));
      return;
    }

    for (const block of data.blocks) {
      container.appendChild(buildBlockCard(block, true));
    }
  } catch (err) {
    showError(container, "Could not load today's plan. Please try again.");
  }
}

function buildBlockCard(block, tappable) {

  const card = document.createElement("div");
  card.className = "block-card";

  const cat = block.category || "";
  if (cat) card.classList.add("cat-" + cat);

  const urgency = getUrgency(block.due_date, block.status);
  if (urgency) card.classList.add("urgency-" + urgency);

  const isDone = block.status === "done";
  if (isDone) card.classList.add("done");

  const title = document.createElement("p");
  title.className = "card-title";
  title.textContent = block.title || "(untitled)";
  card.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "card-meta";

  if (block.minutes_today) {
    const chip = document.createElement("span");
    chip.className = "card-chip";
    chip.textContent = block.minutes_today + " min today";
    meta.appendChild(chip);
  }

  if (block.due_date) {
    const chip = document.createElement("span");
    chip.className = "card-chip";
    if (urgency === "overdue") chip.classList.add("chip-overdue");
    else if (urgency === "today") chip.classList.add("chip-today");
    else if (urgency === "tomorrow") chip.classList.add("chip-tomorrow");
    chip.textContent = urgency === "overdue"
      ? "Overdue · " + formatDate(block.due_date)
      : "Due " + formatDate(block.due_date);
    meta.appendChild(chip);
  }

  card.appendChild(meta);

  if (block.note) {
    const note = document.createElement("p");
    note.className = "card-note";
    note.textContent = block.note;
    card.appendChild(note);
  }

  if (isDone) {
    const badge = document.createElement("p");
    badge.className = "card-done-badge";
    badge.textContent = "✓ Done";
    card.appendChild(badge);
  }

  // Tap to check off (only on undone tasks on the Today screen)
  if (tappable && !isDone) {
    card.addEventListener("click", () => handleCheckOff(block, card));
  }

  return card;
}

/**
 * Handle a tap on a Today card:
 * - Decide whether "done" should be true (minutes_done + minutes_today >= est_minutes)
 * - If done AND due_date < today, open the late-reason modal first
 * - Otherwise call the API immediately
 */
async function handleCheckOff(block, cardEl) {
  const today = todayString();
  const minutesToday = block.minutes_today || 0;
  const minutesDone  = block.minutes_done  || 0;
  const estMinutes   = block.est_minutes   || 0;

  const willBeDone = (minutesDone + minutesToday) >= estMinutes;
  const isLate     = willBeDone && block.due_date && block.due_date < today;

  if (isLate) {
    openLateModal(block, willBeDone, cardEl);
  } else {
    await submitCheckOff(block, willBeDone, null, null, cardEl);
  }
}

async function submitCheckOff(block, done, lateReason, submittedAt, cardEl) {
  const taskId = encodeURIComponent(block.task_id);
  const payload = {
    minutes: block.minutes_today || 0,
    done:    done,
  };
  if (lateReason)  payload.late_reason   = lateReason;
  if (submittedAt) payload.submitted_at  = submittedAt;

  try {
    const res  = await apiFetch("/tasks/" + taskId, {
      method: "PATCH",
      body:   JSON.stringify(payload),
    });
    const data = await res.json();

    if (!res.ok) {
      alert(data.message || "Could not save. Please try again.");
      return;
    }

    // Show the soccer feedback toast before updating the card.
    showToast(done ? "GOAL! ⚽" : "Nice Pass!");

    // Update the card's visual state without a full re-render.
    if (done) {
      cardEl.classList.add("done");
      cardEl.classList.remove("urgency-overdue", "urgency-today", "urgency-tomorrow");
      const badge = document.createElement("p");
      badge.className = "card-done-badge";
      badge.textContent = "✓ Done";
      cardEl.appendChild(badge);
    }

    // Remove the click listener by cloning the node.
    const clone = cardEl.cloneNode(true);
    cardEl.parentNode.replaceChild(clone, cardEl);
  } catch {
    alert("Could not save. Please try again.");
  }
}

async function renderWeek() {
  const container = document.getElementById("week-content");
  container.textContent = "Loading…";

  try {
    const res  = await apiFetch("/plan/week");
    const data = await res.json();

    if (!res.ok) {
      showError(container, data.message || "Could not load this week's plan.");
      return;
    }

    container.textContent = "";

    if (!data.days || data.days.length === 0) {
      container.appendChild(emptyState("No Fixtures Yet.\nCheck back after tonight's planning run."));
      return;
    }

    for (const day of data.days) {
      const section = document.createElement("div");
      section.className = "day-section";

      const heading = document.createElement("p");
      heading.className = "day-heading";
      heading.textContent = formatDate(day.date);
      section.appendChild(heading);

      if (!day.blocks || day.blocks.length === 0) {
        const none = document.createElement("p");
        none.style.cssText = "color:var(--color-muted);font-size:0.875rem;padding:0 2px 8px";
        none.textContent = "Nothing scheduled";
        section.appendChild(none);
      } else {
        for (const block of day.blocks) {
          section.appendChild(buildBlockCard(block, false));
        }
      }

      container.appendChild(section);
    }
  } catch {
    showError(container, "Could not load this week's plan. Please try again.");
  }
}

function prepareAddForm() {
  // Reset the form each time the screen is opened.
  const fields = ["add-title", "add-date", "add-time", "add-minutes", "add-category"];
  for (const id of fields) {
    const el = document.getElementById(id);
    if (el) el.value = "";
  }
  document.getElementById("add-hard-deadline").checked = false;
  hideMsg("add-warnings");
  hideMsg("add-error");
}

async function submitAddItem() {
  hideMsg("add-warnings");
  hideMsg("add-error");

  const title        = document.getElementById("add-title").value.trim();
  const due_date     = document.getElementById("add-date").value;
  const due_time     = document.getElementById("add-time").value || undefined;
  const minutesRaw   = document.getElementById("add-minutes").value;
  const category     = document.getElementById("add-category").value;
  const hard_deadline = document.getElementById("add-hard-deadline").checked;

  if (!title) { showMsgText("add-error", "Title is required."); return; }
  if (!due_date) { showMsgText("add-error", "Due date is required."); return; }
  const est_minutes = parseInt(minutesRaw, 10);
  if (!minutesRaw || isNaN(est_minutes) || est_minutes <= 0) {
    showMsgText("add-error", "Estimated minutes must be a positive number.");
    return;
  }
  if (!category) { showMsgText("add-error", "Please choose a category."); return; }

  const payload = { title, due_date, est_minutes, category, hard_deadline };
  if (due_time) payload.due_time = due_time;

  const btn = document.getElementById("btn-add-submit");
  btn.disabled = true;

  try {
    const res  = await apiFetch("/tasks", {
      method: "POST",
      body:   JSON.stringify(payload),
    });
    const data = await res.json();

    if (!res.ok) {
      showMsgText("add-error", data.message || "Could not save. Please try again.");
      return;
    }

    if (data.warnings && data.warnings.length > 0) {
      showMsgText("add-warnings", "Heads up:\n" + data.warnings.join("\n"));
      // Give the user a moment to read the warning, then navigate.
      await sleep(2200);
    }

    showScreen("today");
  } catch {
    showMsgText("add-error", "Could not save. Please try again.");
  } finally {
    btn.disabled = false;
  }
}

async function renderOverdue() {
  const container = document.getElementById("overdue-content");
  container.textContent = "Loading…";

  try {
    const res  = await apiFetch("/tasks/overdue");
    const data = await res.json();

    if (!res.ok) {
      showError(container, data.message || "Could not load overdue tasks.");
      return;
    }

    container.textContent = "";

    if (!data.tasks || data.tasks.length === 0) {
      container.appendChild(emptyState("No extra time needed. Nice work!"));
      return;
    }

    for (const task of data.tasks) {
      const item = document.createElement("div");
      item.className = "overdue-item";

      const title = document.createElement("p");
      title.className = "overdue-item-title";
      title.textContent = task.title || "(untitled)";
      item.appendChild(title);

      const meta = document.createElement("p");
      meta.className = "overdue-item-meta";
      const parts = [];
      if (task.due_date) parts.push("Due " + formatDate(task.due_date));
      if (task.category) parts.push(capitalize(task.category));
      if (task.est_minutes) parts.push(task.est_minutes + " min estimated");
      meta.textContent = parts.join(" · ");
      item.appendChild(meta);

      container.appendChild(item);
    }
  } catch {
    showError(container, "Could not load overdue tasks. Please try again.");
  }
}

async function submitSetup() {
  hideMsg("setup-error");

  const accepted = document.getElementById("chk-privacy").checked;
  const link     = document.getElementById("inp-schoology").value.trim();

  if (!accepted) {
    showMsgText("setup-error", "Please accept the privacy notice to continue.");
    return;
  }
  if (!link.startsWith("https://")) {
    showMsgText("setup-error", "The Schoology link must start with https://");
    return;
  }

  const btn = document.getElementById("btn-setup-submit");
  btn.disabled = true;

  try {
    const res  = await apiFetch("/setup", {
      method: "POST",
      body:   JSON.stringify({
        privacy_accepted: true,
        schoology_link:   link,
        // Never log the link; it goes straight to the API.
      }),
    });
    const data = await res.json();

    if (!res.ok) {
      showMsgText("setup-error", data.message || "Setup failed. Please try again.");
      return;
    }

    showScreen("today");
  } catch {
    showMsgText("setup-error", "Setup failed. Please try again.");
  } finally {
    btn.disabled = false;
    // Clear the field so the link isn't sitting in the DOM.
    document.getElementById("inp-schoology").value = "";
  }
}

function openLateModal(block, willBeDone, cardEl) {
  const overlay   = document.getElementById("modal-overlay");
  const select    = document.getElementById("late-reason-select");
  const dateGroup = document.getElementById("submitted-date-group");
  const dateInput = document.getElementById("submitted-date-input");
  const errorEl   = document.getElementById("modal-error");

  select.value      = "";
  dateInput.value   = "";
  dateGroup.hidden  = true;
  hideEl(errorEl);
  overlay.hidden = false;

  // Show/hide the submitted-date field when "already submitted" is chosen.
  select.onchange = () => {
    dateGroup.hidden = select.value !== "already submitted";
  };

  document.getElementById("btn-modal-cancel").onclick = () => {
    overlay.hidden = true;
  };

  document.getElementById("btn-modal-confirm").onclick = async () => {
    hideEl(errorEl);
    const reason = select.value;
    if (!reason) {
      showEl(errorEl, "Please choose a reason.");
      return;
    }
    if (reason === "already submitted" && !dateInput.value) {
      showEl(errorEl, "Please enter the date you submitted it.");
      return;
    }

    overlay.hidden = true;
    await submitCheckOff(
      block,
      willBeDone,
      reason,
      reason === "already submitted" ? dateInput.value : null,
      cardEl
    );
  };
}

async function boot() {
  const loadingEl  = document.getElementById("screen-loading");
  const signinEl   = document.getElementById("screen-signin");
  const appEl      = document.getElementById("app");

  // Check for auth callback
  const params = new URLSearchParams(window.location.search);
  const code   = params.get("code");

  if (code) {
    const ok = await handleCallback(code);
    if (!ok) {
      loadingEl.hidden = true;
      signinEl.hidden  = false;
      return;
    }
  }

  // Check for existing session
  const token = getIdToken();
  if (!token) {
    loadingEl.hidden = true;
    signinEl.hidden  = false;
    return;
  }

  // Fetch profile to decide first screen
  try {
    const res  = await apiFetch("/me");
    if (!res.ok) {
      loadingEl.hidden = true;
      signinEl.hidden  = false;
      return;
    }
    const profile = await res.json();

    loadingEl.hidden = true;
    appEl.hidden     = false;

    if (!profile.privacy_accepted || !profile.schoology_connected) {
      showScreen("setup");
    } else {
      showScreen("today");
    }
  } catch {
    loadingEl.hidden = true;
    signinEl.hidden  = false;
  }
}

// Wire up static event listeners once the DOM is ready.
document.addEventListener("DOMContentLoaded", () => {
  const mascotTpl = document.getElementById("mascot-template");
  const mascotSlot = document.getElementById("signin-mascot-slot");
  if (mascotTpl && mascotSlot) {
    mascotSlot.appendChild(mascotTpl.content.cloneNode(true));
  }

  document.getElementById("btn-signin").addEventListener("click", startSignIn);

  ["btn-signout", "btn-signout-week", "btn-signout-overdue"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("click", signOut);
  });

  document.getElementById("btn-setup-submit").addEventListener("click", submitSetup);

  document.getElementById("btn-add-submit").addEventListener("click", submitAddItem);

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => showScreen(btn.dataset.screen));
  });

  boot();
});

function todayString() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function tomorrowString() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Classify urgency from a due_date string (YYYY-MM-DD) and task status.
 * Returns "overdue" | "today" | "tomorrow" | null.
 */
function getUrgency(due_date, status) {
  if (!due_date || status === "done") return null;
  const today    = todayString();
  const tomorrow = tomorrowString();
  if (due_date < today)    return "overdue";
  if (due_date === today)  return "today";
  if (due_date === tomorrow) return "tomorrow";
  return null;
}

/** Format YYYY-MM-DD as a readable string like "Mon, Jun 2". */
function formatDate(dateStr) {
  if (!dateStr) return "";
  // Parse as local date to avoid UTC offset shifting the day.
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

function capitalize(str) {
  if (!str) return "";
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emptyState(message) {
  const div = document.createElement("div");
  div.className = "empty-state";

  const tpl = document.getElementById("mascot-template");
  if (tpl) {
    div.appendChild(tpl.content.cloneNode(true));
  }

  const p = document.createElement("p");
  p.textContent = message;
  div.appendChild(p);
  return div;
}

function showToast(message) {
  const toast = document.createElement("div");
  toast.className = "pb-toast";
  toast.textContent = message;
  document.body.appendChild(toast);
  toast.addEventListener("animationend", () => toast.remove(), { once: true });
}

function showError(container, message) {
  container.textContent = "";
  const p = document.createElement("p");
  p.className = "error-msg";
  p.textContent = message;
  container.appendChild(p);
}

function showMsgText(id, text) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.hidden = false;
}

function hideMsg(id) {
  const el = document.getElementById(id);
  if (el) el.hidden = true;
}

function showEl(el, text) {
  el.textContent = text;
  el.hidden = false;
}

function hideEl(el) {
  el.hidden = true;
}
