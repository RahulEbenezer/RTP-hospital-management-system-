const state = {
  mode: "viewer",
  snapshot: null,
  predictionRequestId: 0,
};

let apiBase = "/api";

function apiUrl(path) {
  return `${apiBase}${path}`;
}

const elements = {
  modeLabel: document.getElementById("modeLabel"),
  connectionStatus: document.getElementById("connectionStatus"),
  clockTime: document.getElementById("clockTime"),
  clockDate: document.getElementById("clockDate"),
  summaryMetrics: document.getElementById("summaryMetrics"),
  nextCustomerCard: document.getElementById("nextCustomerCard"),
  queueList: document.getElementById("queueList"),
  alertsList: document.getElementById("alertsList"),
  analyticsCards: document.getElementById("analyticsCards"),
  activityFeed: document.getElementById("activityFeed"),
  settingsForm: document.getElementById("settingsForm"),
  customerForm: document.getElementById("customerForm"),
  viewerPredictionForm: document.getElementById("viewerPredictionForm"),
  viewerPredictionResult: document.getElementById("viewerPredictionResult"),
  serveNextButton: document.getElementById("serveNextButton"),
  simulateArrivalButton: document.getElementById("simulateArrivalButton"),
  metricTemplate: document.getElementById("metricTemplate"),
  modeButtons: Array.from(document.querySelectorAll(".mode-button")),
  adminOnly: Array.from(document.querySelectorAll(".admin-only")),
  viewerOnly: Array.from(document.querySelectorAll(".viewer-only")),
};

const debouncedPredictionRefresh = debounce(refreshViewerPrediction, 250);

init();

async function init() {
  startLiveClock();
  bindEvents();
  const connected = await resolveApiBase();
  if (!connected) {
    elements.connectionStatus.textContent = "Offline";
    window.alert("Could not connect to the Hospital Management API. Start server.js and refresh.");
    return;
  }
  await loadInitialState();
  connectRealtime();
}

async function resolveApiBase() {
  const candidates = getApiBaseCandidates();
  let lastError = null;

  for (const candidate of candidates) {
    try {
      const response = await fetch(`${candidate}/state`, {
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        lastError = new Error(`HTTP ${response.status}`);
        continue;
      }

      const payload = await response.json();
      if (payload && payload.summary && Array.isArray(payload.queue)) {
        apiBase = candidate;
        return true;
      }
      lastError = new Error("Unexpected API response shape.");
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) {
    console.error("API discovery failed:", lastError);
  }
  return false;
}

function getApiBaseCandidates() {
  const candidates = new Set(["/api"]);
  const isHttp = window.location.protocol === "http:" || window.location.protocol === "https:";
  const hosts = new Set(["localhost", "127.0.0.1"]);
  if (window.location.hostname) {
    hosts.add(window.location.hostname);
  }

  if (isHttp) {
    for (const host of hosts) {
      for (let port = 3010; port <= 3020; port += 1) {
        candidates.add(`${window.location.protocol}//${host}:${port}/api`);
      }
    }
    return Array.from(candidates);
  }

  for (const host of hosts) {
    for (let port = 3010; port <= 3020; port += 1) {
      candidates.add(`http://${host}:${port}/api`);
    }
  }

  return Array.from(candidates);
}

function bindEvents() {
  elements.modeButtons.forEach((button) => {
    button.addEventListener("click", () => switchMode(button.dataset.mode));
  });

  elements.settingsForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    await postJson(apiUrl("/admin/settings"), serializeForm(event.currentTarget));
  });

  elements.customerForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    await postJson(apiUrl("/admin/customers"), serializeForm(event.currentTarget));
    event.currentTarget.reset();
    event.currentTarget.elements.partySize.value = 1;
    debouncedPredictionRefresh();
  });

  elements.viewerPredictionForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const payload = await postJson(apiUrl("/customer/join"), serializeForm(event.currentTarget));
    if (!payload?.state) {
      return;
    }

    const joinedCustomer = payload.state.queue[payload.state.queue.length - 1];
    renderViewerPrediction({
      ...joinedCustomer,
      queuePosition: payload.state.summary.queueLength,
    }, true);
    event.currentTarget.reset();
    event.currentTarget.elements.partySize.value = 1;
    debouncedPredictionRefresh();
  });

  elements.viewerPredictionForm.querySelectorAll("input, select").forEach((input) => {
    input.addEventListener("input", debouncedPredictionRefresh);
    input.addEventListener("change", debouncedPredictionRefresh);
  });

  elements.serveNextButton.addEventListener("click", async () => {
    await postJson(apiUrl("/admin/serve-next"), {});
  });

  elements.simulateArrivalButton.addEventListener("click", async () => {
    await postJson(apiUrl("/admin/simulate-arrival"), {});
  });
}

async function loadInitialState() {
  const response = await fetch(apiUrl("/state"));
  const snapshot = await response.json();
  applySnapshot(snapshot);
  await refreshViewerPrediction();
}

function connectRealtime() {
  const source = new EventSource(apiUrl("/events"));
  source.onopen = () => {
    elements.connectionStatus.textContent = "Live";
  };
  source.onmessage = (event) => {
    const payload = JSON.parse(event.data);
    applySnapshot(payload.state);
  };
  source.onerror = () => {
    elements.connectionStatus.textContent = "Reconnecting...";
  };
}

function switchMode(mode) {
  state.mode = mode;
  elements.modeLabel.textContent = mode === "admin" ? "Staff Dashboard" : "Patient Dashboard";
  elements.modeButtons.forEach((button) => {
    button.classList.toggle("active", button.dataset.mode === mode);
  });
  elements.adminOnly.forEach((item) => item.classList.toggle("hidden", mode !== "admin"));
  elements.viewerOnly.forEach((item) => item.classList.toggle("hidden", mode !== "viewer"));

  if (state.snapshot) {
    renderQueue(state.snapshot.queue);
  }
  if (mode === "viewer") {
    debouncedPredictionRefresh();
  }
}

function applySnapshot(snapshot) {
  state.snapshot = snapshot;
  renderSummary(snapshot);
  renderNextCustomer(snapshot.nextCustomer);
  renderQueue(snapshot.queue);
  renderAlerts(snapshot.alerts);
  renderAnalytics(snapshot);
  hydrateSettings(snapshot.settings);
  debouncedPredictionRefresh();
}

function renderSummary(snapshot) {
  const metrics = [
    ["Patients Waiting", `${snapshot.summary.queueLength}`],
    ["Avg Predicted Wait", `${snapshot.summary.averagePredictedWait} mins`],
    ["Consultation Capacity", `${snapshot.summary.serviceCapacityPerHour}/hour`],
    ["Patient Arrivals", `${snapshot.summary.arrivalRatePerHour}/hour`],
    ["Patients Attended", `${snapshot.summary.servedCustomers}`],
    ["Ward Load", `${snapshot.summary.loadFactor}x`],
  ];

  elements.summaryMetrics.innerHTML = "";
  metrics.forEach(([label, value]) => {
    const node = elements.metricTemplate.content.firstElementChild.cloneNode(true);
    node.classList.add("fade-in");
    node.querySelector(".metric-label").textContent = label;
    node.querySelector(".metric-value").textContent = value;
    elements.summaryMetrics.appendChild(node);
  });
}

function renderNextCustomer(customer) {
  if (!customer) {
    elements.nextCustomerCard.innerHTML = '<p class="empty-state">No patient waiting right now.</p>';
    return;
  }

  elements.nextCustomerCard.innerHTML = `
    <div class="fade-in">
      <div class="queue-badge">${customer.ticketNumber}</div>
      <h3>${escapeHtml(customer.name)}</h3>
      <p class="queue-meta">${escapeHtml(customer.serviceType)} for party of ${customer.partySize} via ${escapeHtml(customer.channel)}</p>
      <p class="queue-meta">Registered ${customer.joinedMinutesAgo} mins ago</p>
      <p><strong>Predicted wait:</strong> ${customer.predictedWaitMinutes} mins</p>
      <p class="queue-meta">Estimated consultation time: ${customer.estimatedServiceMinutes} mins</p>
    </div>
  `;
}

function renderQueue(queue) {
  if (!queue.length) {
    elements.queueList.innerHTML = '<p class="empty-state">No patients are currently waiting.</p>';
    return;
  }

  elements.queueList.innerHTML = queue.map((customer) => `
    <article class="queue-item fade-in">
      <div class="queue-main">
        <span class="queue-badge">${customer.ticketNumber}</span>
        <strong>${escapeHtml(customer.name)}</strong>
        <p class="queue-meta">${escapeHtml(customer.serviceType)} for party of ${customer.partySize} via ${escapeHtml(customer.channel)}</p>
      </div>
      <div>
        <p class="queue-meta">Registered ${customer.joinedMinutesAgo} mins ago</p>
        <p class="queue-meta">Predicted wait: ${customer.predictedWaitMinutes} mins</p>
        <p class="queue-meta">Estimated service: ${customer.estimatedServiceMinutes} mins${customer.assistanceRequired ? " • extra assistance" : ""}</p>
      </div>
      <div class="queue-actions">
        ${state.mode === "admin"
          ? `<button class="danger-button" data-remove-id="${customer.id}">Remove</button>`
          : `<span class="status-pill ${customer.nearTurn ? "warn" : ""}">${customer.statusLabel}</span>`}
      </div>
    </article>
  `).join("");

  elements.queueList.querySelectorAll("[data-remove-id]").forEach((button) => {
    button.addEventListener("click", async () => {
      await postJson(apiUrl("/admin/remove-customer"), { id: button.dataset.removeId });
    });
  });
}

function renderAlerts(alerts) {
  if (!alerts.length) {
    elements.alertsList.innerHTML = '<p class="empty-state">No upcoming patient alerts right now.</p>';
    return;
  }

  elements.alertsList.innerHTML = alerts.map((customer) => `
    <article class="alert-item fade-in">
      <strong class="alert-title">${escapeHtml(customer.name)} (${customer.ticketNumber})</strong>
      <p class="alert-copy">Please be ready for consultation. Estimated wait: ${customer.predictedWaitMinutes} mins.</p>
    </article>
  `).join("");
}

function renderAnalytics(snapshot) {
  const cards = [
    ["Historical Avg Service", `${snapshot.analytics.historicalAverageServiceMinutes} mins`],
    ["Peak Load Score", `${snapshot.summary.peakScore}%`],
    ["Busiest Window", snapshot.analytics.busiestWindowLabel],
  ];

  elements.analyticsCards.innerHTML = cards.map(([label, value]) => `
    <article class="metric-card fade-in">
      <span class="metric-label">${label}</span>
      <strong class="metric-value">${value}</strong>
    </article>
  `).join("");

  if (!snapshot.analytics.recentActivity.length) {
    elements.activityFeed.innerHTML = '<p class="empty-state">No recent activity yet.</p>';
    return;
  }

  elements.activityFeed.innerHTML = snapshot.analytics.recentActivity.map((entry) => `
    <article class="activity-item fade-in">
      <strong>${escapeHtml(entry.message)}</strong>
      <div class="activity-time">${new Date(entry.timestamp).toLocaleTimeString()}</div>
    </article>
  `).join("");
}

function hydrateSettings(settings) {
  Object.entries(settings).forEach(([key, value]) => {
    const input = elements.settingsForm.elements[key];
    if (input) {
      input.value = value;
    }
  });
}

async function refreshViewerPrediction() {
  if (state.mode !== "viewer") {
    return null;
  }

  const requestId = ++state.predictionRequestId;
  const payload = await postJson(apiUrl("/predict"), serializeForm(elements.viewerPredictionForm), {
    applyState: false,
    showAlert: false,
  });
  if (!payload?.prediction || requestId !== state.predictionRequestId) {
    return null;
  }

  renderViewerPrediction(payload.prediction);
  return payload.prediction;
}

function renderViewerPrediction(prediction, joined = false) {
  if (!prediction) {
    elements.viewerPredictionResult.innerHTML = "Fill in patient details to see a live estimated wait time.";
    return;
  }

  elements.viewerPredictionResult.innerHTML = `
    <div class="fade-in">
      <strong>${joined ? `Patient registered. Live wait: ${prediction.predictedWaitMinutes} mins` : `Predicted wait: ${prediction.predictedWaitMinutes} mins`}</strong>
      <p class="queue-meta">Token ${prediction.ticketNumber} • Position ${prediction.queuePosition}</p>
      <p class="queue-meta">${escapeHtml(prediction.serviceType)} for party of ${prediction.partySize}${prediction.assistanceRequired ? " • extra assistance included" : ""}</p>
      <p class="queue-meta">Estimated consultation duration: ${prediction.estimatedServiceMinutes} mins via ${escapeHtml(prediction.channel)}</p>
      ${joined ? '<p class="queue-meta">Your live wait estimate will keep changing as patient flow updates.</p>' : ""}
    </div>
  `;
}

function startLiveClock() {
  if (!elements.clockTime || !elements.clockDate) {
    return;
  }

  const refreshClock = () => {
    const now = new Date();
    elements.clockTime.textContent = now.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    elements.clockDate.textContent = now.toLocaleDateString([], {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  };

  refreshClock();
  window.setInterval(refreshClock, 1000);
}

async function postJson(url, body, options = {}) {
  const { applyState = true, showAlert = true } = options;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const payloadText = await response.text();
    let payload = null;
    try {
      payload = payloadText ? JSON.parse(payloadText) : null;
    } catch {
      payload = null;
    }
    if (showAlert) {
      window.alert(payload?.error || `Request failed (${response.status}).`);
    }
    return null;
  }

  const payload = await response.json();
  if (applyState && payload.state) {
    applySnapshot(payload.state);
  }
  return payload;
}

function serializeForm(form) {
  const values = {};
  Array.from(form.elements).forEach((element) => {
    if (!element.name) {
      return;
    }
    values[element.name] = element.type === "checkbox" ? element.checked : element.value;
  });
  return values;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function debounce(callback, delay) {
  let timerId = null;
  return (...args) => {
    window.clearTimeout(timerId);
    timerId = window.setTimeout(() => callback(...args), delay);
  };
}
