// Playbook front end: sign-in, API calls, and screens.

"use strict";

// ── PKCE helpers ─────────────────────────────────────────────────────────────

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

async function computeCodeChallenge(verifier) {
  const digest = await sha256(verifier);
  return base64urlEncode(digest);
}

// ── Token storage ─────────────────────────────────────────────────────────────

const LS_ID_TOKEN      = "pb_id_token";
const LS_REFRESH_TOKEN = "pb_refresh_token";
const LS_VERIFIER      = "pb_code_verifier";
const LS_TEAMMATE      = "pb_teammate";

function saveTokens(id_token, refresh_token) {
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

// ── Teammate helpers ──────────────────────────────────────────────────────────

/**
 * Return the saved TEAMMATES entry, defaulting to Zip if nothing is saved
 * or the saved id no longer matches any entry.
 */
function getTeammate() {
  const saved = localStorage.getItem(LS_TEAMMATE);
  const found = saved && TEAMMATES.find((t) => t.id === saved);
  return found || TEAMMATES[0]; // Zip is index 0
}

function saveTeammate(id) {
  localStorage.setItem(LS_TEAMMATE, id);
}

function hasTeammate() {
  return Boolean(localStorage.getItem(LS_TEAMMATE));
}

// ── Auth ──────────────────────────────────────────────────────────────────────

const REDIRECT_URI = window.location.origin + "/";

async function startSignIn() {
  const verifier  = generateCodeVerifier();
  const challenge = await computeCodeChallenge(verifier);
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
  if (!verifier) return false;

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
    history.replaceState(null, "", window.location.pathname);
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
    saveTokens(data.id_token, null);
    return true;
  } catch {
    return false;
  }
}

function signOut() {
  clearTokens();
  const params = new URLSearchParams({
    client_id:  CLIENT_ID,
    logout_uri: REDIRECT_URI,
  });
  window.location.href = COGNITO_DOMAIN + "/logout?" + params.toString();
}

// ── API ───────────────────────────────────────────────────────────────────────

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

// ── Screen routing ────────────────────────────────────────────────────────────

const SCREEN_IDS = ["buddy-picker", "setup", "today", "week", "add", "overdue"];

function showScreen(name) {
  for (const id of SCREEN_IDS) {
    const el = document.getElementById("screen-" + id);
    if (el) el.hidden = (id !== name);
  }

  // Nav highlight (picker and setup don't have nav tabs)
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.screen === name);
  });

  if      (name === "today")        renderToday();
  else if (name === "week")         renderWeek();
  else if (name === "overdue")      renderOverdue();
  else if (name === "add")          prepareAddForm();
  else if (name === "buddy-picker") renderBuddyPicker();
}

// ── Buddy picker screen ───────────────────────────────────────────────────────

// Tracks which teammate id is currently highlighted in the picker.
let pickerSelectedId = null;

function renderBuddyPicker(afterPickGoTo) {
  // afterPickGoTo defaults to "today"
  const goTo = afterPickGoTo || "today";

  const grid    = document.getElementById("buddy-grid");
  const preview = document.getElementById("buddy-preview");
  const btn     = document.getElementById("btn-pick-confirm");

  grid.textContent    = "";
  preview.textContent = "";

  pickerSelectedId = getTeammate().id;

  function buildCell(mate) {
    const cell = document.createElement("div");
    cell.className = "buddy-cell";
    if (mate.id === pickerSelectedId) cell.classList.add("selected");

    // SVG buddy — safe because buddySvg() builds from TEAMMATES constants only
    cell.innerHTML = buddySvg(mate, "ready", 72);

    const name = document.createElement("div");
    name.className = "buddy-cell-name";
    name.textContent = mate.name;
    cell.appendChild(name);

    const role = document.createElement("div");
    role.className = "buddy-cell-role";
    role.textContent = mate.role;
    cell.appendChild(role);

    cell.addEventListener("click", () => {
      pickerSelectedId = mate.id;
      // Update selected border on all cells
      grid.querySelectorAll(".buddy-cell").forEach((c) => c.classList.remove("selected"));
      cell.classList.add("selected");
      // Refresh preview
      buildPreview(mate);
      // Update button label
      btn.textContent = "Start with " + mate.name;
    });

    return cell;
  }

  function buildPreview(mate) {
    preview.textContent = "";

    const line = document.createElement("p");
    line.className = "buddy-preview-line";
    // Use a typographic quote to avoid innerHTML; the line comes from TEAMMATES constants
    line.textContent = "\u201C" + mate.line + "\u201D";
    preview.appendChild(line);

    const moods = document.createElement("div");
    moods.className = "buddy-moods";

    [
      { mood: "ready",  label: "Ready" },
      { mood: "happy",  label: "GOAL!" },
      { mood: "sleepy", label: "Rest day" },
    ].forEach(({ mood, label }) => {
      const item = document.createElement("div");
      item.className = "buddy-mood-item";

      // buddySvg() output is static SVG from constants — safe to inject
      item.innerHTML = buddySvg(mate, mood, 60);

      const lbl = document.createElement("div");
      lbl.className = "buddy-mood-label";
      lbl.textContent = label;
      item.appendChild(lbl);

      moods.appendChild(item);
    });

    preview.appendChild(moods);
  }

  TEAMMATES.forEach((mate) => grid.appendChild(buildCell(mate)));
  buildPreview(getTeammate());

  const current = getTeammate();
  btn.textContent = "Start with " + current.name;

  // Wire confirm button (replace any old listener by cloning)
  const freshBtn = btn.cloneNode(true);
  btn.parentNode.replaceChild(freshBtn, btn);
  freshBtn.id = "btn-pick-confirm";

  freshBtn.addEventListener("click", () => {
    saveTeammate(pickerSelectedId);
    showScreen(goTo);
  });
}

// ── Today screen ──────────────────────────────────────────────────────────────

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

    // Update the matchday label with today's date
    const matchdayLabel = document.getElementById("today-matchday-label");
    if (matchdayLabel && data.date) {
      matchdayLabel.textContent = formatDate(data.date).toUpperCase() + " · MATCHDAY";
    }

    container.textContent = "";

    const blocks      = data.blocks || [];
    const totalBlocks = blocks.length;
    const doneBlocks  = blocks.filter((b) => b.status === "done").length;
    const leftBlocks  = totalBlocks - doneBlocks;

    const mate = getTeammate();

    // Determine hero mood
    let heroMood;
    if (totalBlocks === 0) {
      heroMood = "sleepy";
    } else if (doneBlocks === totalBlocks) {
      heroMood = "happy";
    } else {
      heroMood = "ready";
    }

    // Hero card
    container.appendChild(buildHeroCard(mate, heroMood, leftBlocks, doneBlocks, totalBlocks));

    if (totalBlocks === 0) {
      container.appendChild(emptyState("No drills today — rest up!"));
      return;
    }

    for (const block of blocks) {
      container.appendChild(buildBlockCard(block, true));
    }
  } catch {
    showError(container, "Could not load today's plan. Please try again.");
  }
}

/**
 * Build the hero card with buddy, speech bubble, and match progress bar.
 * All user-generated text uses textContent. Only the buddy SVG uses innerHTML
 * (safe: buddySvg() is built from TEAMMATES constants).
 */
function buildHeroCard(mate, mood, leftBlocks, doneBlocks, totalBlocks) {
  const card = document.createElement("div");
  card.className = "hero-card";

  // Buddy (tappable — opens the picker)
  const buddyWrap = document.createElement("div");
  buddyWrap.className = "hero-buddy";
  buddyWrap.setAttribute("aria-label", "Change teammate");
  buddyWrap.setAttribute("role", "button");
  buddyWrap.setAttribute("tabindex", "0");
  buddyWrap.innerHTML = buddySvg(mate, mood, 104);
  buddyWrap.id = "hero-buddy-el";
  buddyWrap.addEventListener("click", () => showScreen("buddy-picker"));

  card.appendChild(buddyWrap);

  // Right column
  const right = document.createElement("div");
  right.className = "hero-right";

  // Speech bubble
  const bubble = document.createElement("div");
  bubble.className = "speech-bubble";
  if (totalBlocks === 0) {
    bubble.textContent = "Rest day. See you on the pitch tomorrow!";
  } else if (doneBlocks === totalBlocks) {
    bubble.textContent = "Full time — all drills done. Nice work!";
  } else if (leftBlocks === 1) {
    bubble.textContent = "One drill left. Finish strong!";
  } else {
    bubble.textContent = leftBlocks + " drills to go. Let's get to work!";
  }
  right.appendChild(bubble);

  // Progress
  const progressWrap = document.createElement("div");

  const progressLabel = document.createElement("div");
  progressLabel.className = "progress-label";
  progressLabel.textContent = "Match progress";
  progressWrap.appendChild(progressLabel);

  const track = document.createElement("div");
  track.className = "progress-track";

  const fill = document.createElement("div");
  fill.className = "progress-fill";
  const pct = totalBlocks > 0 ? Math.round((doneBlocks / totalBlocks) * 100) : 0;
  fill.style.width = pct + "%";
  track.appendChild(fill);
  progressWrap.appendChild(track);

  right.appendChild(progressWrap);
  card.appendChild(right);

  return card;
}

/**
 * Build a task card for Today (tappable=true) or Week (tappable=false).
 * Task titles and notes use textContent — never innerHTML.
 */
function buildBlockCard(block, tappable) {
  const card = document.createElement("div");
  card.className = "block-card";

  const cat = block.category || "";
  if (cat) card.classList.add("cat-" + cat);

  const urgency = getUrgency(block.due_date, block.status);
  if (urgency) card.classList.add("urgency-" + urgency);

  const isDone = block.status === "done";
  if (isDone) card.classList.add("done");

  // Minutes column
  const mins = document.createElement("div");
  mins.className = "card-mins";

  const minsNum = document.createElement("div");
  minsNum.className = "card-mins-number";
  minsNum.textContent = block.minutes_today || "—";
  mins.appendChild(minsNum);

  const minsLbl = document.createElement("div");
  minsLbl.className = "card-mins-label";
  minsLbl.textContent = "MIN";
  mins.appendChild(minsLbl);

  card.appendChild(mins);

  // Body
  const body = document.createElement("div");
  body.className = "card-body";

  const title = document.createElement("div");
  title.className = "card-title";
  title.textContent = block.title || "(untitled)";
  body.appendChild(title);

  if (block.note) {
    const note = document.createElement("div");
    note.className = "card-note";
    note.textContent = block.note;
    body.appendChild(note);
  }

  if (block.due_date) {
    const due = document.createElement("div");
    due.className = "card-due";
    if (urgency === "overdue") {
      due.classList.add("due-overdue");
      due.textContent = "Overdue · " + formatDate(block.due_date);
    } else if (urgency === "today") {
      due.classList.add("due-today");
      due.textContent = "Due today · " + formatDate(block.due_date);
    } else if (urgency === "tomorrow") {
      due.classList.add("due-tomorrow");
      due.textContent = "Due tomorrow · " + formatDate(block.due_date);
    } else {
      due.textContent = "Due " + formatDate(block.due_date);
    }
    body.appendChild(due);
  }

  if (isDone) {
    const doneText = document.createElement("div");
    doneText.className = "card-done-text";
    doneText.textContent = "✓ Done";
    body.appendChild(doneText);
  }

  card.appendChild(body);

  // Check circle
  const circle = document.createElement("div");
  circle.className = "card-check";
  if (isDone) {
    circle.classList.add("checked");
    circle.textContent = "✓";
  }
  card.appendChild(circle);

  // Tap to check off (only on undone tasks on the Today screen)
  if (tappable && !isDone) {
    card.addEventListener("click", () => handleCheckOff(block, card));
  }

  return card;
}

// ── Check-off logic ───────────────────────────────────────────────────────────

async function handleCheckOff(block, cardEl) {
  const today        = todayString();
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
  if (lateReason)  payload.late_reason  = lateReason;
  if (submittedAt) payload.submitted_at = submittedAt;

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

    showToast(done ? "GOAL! ⚽" : "Nice pass!");

    // Flash happy buddy on the hero card for 1.5 s, then revert
    if (done) {
      const heroEl = document.getElementById("hero-buddy-el");
      if (heroEl) {
        const mate = getTeammate();
        heroEl.innerHTML = buddySvg(mate, "happy", 104);
        setTimeout(() => {
          if (heroEl) heroEl.innerHTML = buddySvg(mate, "ready", 104);
        }, 1500);
      }
    }

    // Update the card in-place
    if (done) {
      cardEl.classList.add("done");
      cardEl.classList.remove("urgency-overdue", "urgency-today", "urgency-tomorrow");

      // Add done text to body
      const body = cardEl.querySelector(".card-body");
      if (body) {
        const doneText = document.createElement("div");
        doneText.className = "card-done-text";
        doneText.textContent = "✓ Done";
        body.appendChild(doneText);
      }

      // Check the circle
      const circle = cardEl.querySelector(".card-check");
      if (circle) {
        circle.classList.add("checked");
        circle.textContent = "✓";
      }
    }

    // Remove the click listener by cloning the node
    const clone = cardEl.cloneNode(true);
    cardEl.parentNode.replaceChild(clone, cardEl);
  } catch {
    alert("Could not save. Please try again.");
  }
}

// ── Week screen ───────────────────────────────────────────────────────────────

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
      container.appendChild(emptyState("No fixtures yet. Check back after tonight's planning run."));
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
        none.style.cssText = "color:var(--text-label);font-size:0.875rem;padding:0 2px 8px";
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

// ── Add screen ────────────────────────────────────────────────────────────────

function prepareAddForm() {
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

  const title         = document.getElementById("add-title").value.trim();
  const due_date      = document.getElementById("add-date").value;
  const due_time      = document.getElementById("add-time").value || undefined;
  const minutesRaw    = document.getElementById("add-minutes").value;
  const category      = document.getElementById("add-category").value;
  const hard_deadline = document.getElementById("add-hard-deadline").checked;

  if (!title)    { showMsgText("add-error", "Title is required."); return; }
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
      await sleep(2200);
    }

    showScreen("today");
  } catch {
    showMsgText("add-error", "Could not save. Please try again.");
  } finally {
    btn.disabled = false;
  }
}

// ── Overdue / Extra Time screen ───────────────────────────────────────────────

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
      container.appendChild(emptyState("No extra time needed — nice work!"));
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
      if (task.due_date)    parts.push("Due " + formatDate(task.due_date));
      if (task.category)    parts.push(capitalize(task.category));
      if (task.est_minutes) parts.push(task.est_minutes + " min estimated");
      meta.textContent = parts.join(" · ");
      item.appendChild(meta);

      container.appendChild(item);
    }
  } catch {
    showError(container, "Could not load overdue tasks. Please try again.");
  }
}

// ── Setup screen ──────────────────────────────────────────────────────────────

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
      }),
    });
    const data = await res.json();

    if (!res.ok) {
      showMsgText("setup-error", data.message || "Setup failed. Please try again.");
      return;
    }

    // After setup, always show the teammate picker before Today
    showScreen("buddy-picker");
  } catch {
    showMsgText("setup-error", "Setup failed. Please try again.");
  } finally {
    btn.disabled = false;
    document.getElementById("inp-schoology").value = "";
  }
}

// ── Late-reason modal ─────────────────────────────────────────────────────────

function openLateModal(block, willBeDone, cardEl) {
  const overlay   = document.getElementById("modal-overlay");
  const select    = document.getElementById("late-reason-select");
  const dateGroup = document.getElementById("submitted-date-group");
  const dateInput = document.getElementById("submitted-date-input");
  const errorEl   = document.getElementById("modal-error");

  select.value     = "";
  dateInput.value  = "";
  dateGroup.hidden = true;
  hideEl(errorEl);
  overlay.hidden = false;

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

// ── Boot ──────────────────────────────────────────────────────────────────────

async function boot() {
  const loadingEl = document.getElementById("screen-loading");
  const signinEl  = document.getElementById("screen-signin");
  const appEl     = document.getElementById("app");

  // Handle OAuth callback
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
    const res = await apiFetch("/me");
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
    } else if (!hasTeammate()) {
      // First time after setup: show the picker, then go to today
      showScreen("buddy-picker");
    } else {
      showScreen("today");
    }
  } catch {
    loadingEl.hidden = true;
    signinEl.hidden  = false;
  }
}

// ── DOMContentLoaded wiring ───────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", () => {
  // Sign-in screen buddy
  const signinSlot = document.getElementById("signin-mascot-slot");
  if (signinSlot) {
    signinSlot.innerHTML = buddySvg(getTeammate(), "ready", 96);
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

// ── Utility helpers ───────────────────────────────────────────────────────────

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

function getUrgency(due_date, status) {
  if (!due_date || status === "done") return null;
  const today    = todayString();
  const tomorrow = tomorrowString();
  if (due_date < today)      return "overdue";
  if (due_date === today)    return "today";
  if (due_date === tomorrow) return "tomorrow";
  return null;
}

function formatDate(dateStr) {
  if (!dateStr) return "";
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

/**
 * Build an empty-state element with the sleepy buddy and a message.
 * message is a plain string set via textContent.
 */
function emptyState(message) {
  const div = document.createElement("div");
  div.className = "empty-state";

  // Sleepy buddy — buddySvg() output is static SVG from constants
  div.innerHTML = buddySvg(getTeammate(), "sleepy", 80);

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
