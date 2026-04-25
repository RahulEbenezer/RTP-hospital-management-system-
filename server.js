const http = require("http");
const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");

const PORT = Number(process.env.PORT) || 3010;
const PUBLIC_DIR = path.join(__dirname, "public");

const state = {
  queue: [],
  serviceCounters: 3,
  avgServiceMinutes: 6,
  arrivalRatePerHour: 22,
  alertsThresholdMinutes: 5,
  servedCustomers: 0,
  servedHistory: [5, 6, 7, 5, 8, 6, 5, 7, 6, 9],
  recentActivity: [],
};

const sseClients = new Set();

seedDemoData();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = normalizeRequestPath(url.pathname);
    const isApiRequest = pathname === "/api" || pathname.startsWith("/api/");

    if (isApiRequest) {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    }

    if (isApiRequest && req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && (pathname === "/api" || pathname === "/api/state")) {
      return sendJson(res, 200, getDashboardState());
    }

    if (req.method === "GET" && pathname === "/api/events") {
      return handleSse(req, res);
    }

    if (req.method === "POST" && pathname === "/api/predict") {
      const body = await readJson(req);
      return sendJson(res, 200, { ok: true, prediction: getProspectivePrediction(body) });
    }

    if (req.method === "POST" && pathname === "/api/customer/join") {
      const body = await readJson(req);
      const customer = addCustomer(body);
      pushSnapshot("customer_joined");
      return sendJson(res, 201, { ok: true, customer, state: getDashboardState() });
    }

    if (req.method === "POST" && pathname === "/api/admin/settings") {
      const body = await readJson(req);
      updateSettings(body);
      pushSnapshot("settings_updated");
      return sendJson(res, 200, { ok: true, state: getDashboardState() });
    }

    if (req.method === "POST" && pathname === "/api/admin/customers") {
      const body = await readJson(req);
      const customer = addCustomer(body);
      pushSnapshot("customer_added");
      return sendJson(res, 201, { ok: true, customer, state: getDashboardState() });
    }

    if (req.method === "POST" && pathname === "/api/admin/serve-next") {
      const served = serveNextCustomer();
      pushSnapshot("customer_served");
      return sendJson(res, 200, { ok: true, served, state: getDashboardState() });
    }

    if (req.method === "POST" && pathname === "/api/admin/remove-customer") {
      const body = await readJson(req);
      const removed = removeCustomer(body.id);
      pushSnapshot("customer_removed");
      return sendJson(res, 200, { ok: true, removed, state: getDashboardState() });
    }

    if (req.method === "POST" && pathname === "/api/admin/simulate-arrival") {
      const customer = addCustomer({
        name: `Walk-in ${state.queue.length + state.servedCustomers + 1}`,
        partySize: 1 + Math.floor(Math.random() * 4),
        channel: "Walk-in",
        serviceType: "General Inquiry",
      });
      pushSnapshot("simulated_arrival");
      return sendJson(res, 201, { ok: true, customer, state: getDashboardState() });
    }

    return serveStatic(pathname, res);
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: error.message || "Unexpected server error." });
  }
});

startServer(PORT);

function startServer(port, attemptsLeft = 10) {
  const onError = (error) => {
    cleanup();
    if (error.code === "EADDRINUSE" && attemptsLeft > 0) {
      const nextPort = port + 1;
      console.log(`Port ${port} is busy. Trying http://localhost:${nextPort} ...`);
      startServer(nextPort, attemptsLeft - 1);
      return;
    }
    throw error;
  };

  const onListening = () => {
    cleanup();
    console.log(`Hospital management system running at http://localhost:${port}`);
  };

  const cleanup = () => {
    server.off("error", onError);
    server.off("listening", onListening);
  };

  server.once("error", onError);
  server.once("listening", onListening);
  server.listen(port);
}

function seedDemoData() {
  const starters = [
    { name: "Aarav", partySize: 2, channel: "Mobile App", serviceType: "General Inquiry", joinedMinutesAgo: 12 },
    { name: "Priya", partySize: 1, channel: "Walk-in", serviceType: "Payment", joinedMinutesAgo: 10 },
    { name: "Omar", partySize: 3, channel: "Kiosk", serviceType: "Document Verification", assistanceRequired: true, joinedMinutesAgo: 8 },
    { name: "Lina", partySize: 2, channel: "Web Portal", serviceType: "General Inquiry", joinedMinutesAgo: 5 },
    { name: "Noah", partySize: 4, channel: "Mobile App", serviceType: "Technical Support", joinedMinutesAgo: 2 },
  ];

  for (const entry of starters) {
    state.queue.push({
      id: randomUUID(),
      ticketNumber: createTicket(),
      name: entry.name,
      partySize: entry.partySize,
      channel: entry.channel,
      serviceType: entry.serviceType,
      assistanceRequired: Boolean(entry.assistanceRequired),
      joinedAt: Date.now() - entry.joinedMinutesAgo * 60 * 1000,
    });
  }
}

function getDashboardState() {
  const queue = state.queue.map((customer) => ({
    ...customer,
    estimatedServiceMinutes: estimateCustomerServiceMinutes(customer),
  }));
  const predictedWaits = buildPredictedWaits(queue);
  const enrichedQueue = queue.map((customer, index) => {
    const predictedWaitMinutes = predictedWaits[index];
    return {
      ...customer,
      joinedMinutesAgo: Math.max(0, Math.round((Date.now() - customer.joinedAt) / 60000)),
      predictedWaitMinutes,
      nearTurn: predictedWaitMinutes <= state.alertsThresholdMinutes,
      statusLabel: predictedWaitMinutes <= state.alertsThresholdMinutes ? "Near turn" : "Waiting",
    };
  });

  const totalPredictedWait = enrichedQueue.reduce((sum, customer) => sum + customer.predictedWaitMinutes, 0);
  const averagePredictedWait = enrichedQueue.length ? roundTo(totalPredictedWait / enrichedQueue.length, 1) : 0;
  const serviceCapacityPerHour = roundTo((60 / state.avgServiceMinutes) * state.serviceCounters, 1);

  return {
    generatedAt: Date.now(),
    settings: {
      serviceCounters: state.serviceCounters,
      avgServiceMinutes: state.avgServiceMinutes,
      arrivalRatePerHour: state.arrivalRatePerHour,
      alertsThresholdMinutes: state.alertsThresholdMinutes,
    },
    summary: {
      queueLength: enrichedQueue.length,
      averagePredictedWait,
      serviceCapacityPerHour,
      arrivalRatePerHour: state.arrivalRatePerHour,
      servedCustomers: state.servedCustomers,
      loadFactor: getLoadFactor(),
      peakScore: roundTo((state.arrivalRatePerHour / Math.max(serviceCapacityPerHour, 1)) * 100, 0),
    },
    analytics: {
      historicalAverageServiceMinutes: getHistoricalServiceAverage(),
      busiestWindowLabel: getBusiestWindowLabel(),
      recentActivity: state.recentActivity,
    },
    queue: enrichedQueue,
    nextCustomer: enrichedQueue[0] || null,
    alerts: enrichedQueue.filter((customer) => customer.nearTurn),
  };
}

function getProspectivePrediction(body) {
  const candidate = normalizeCustomerDetails(body, {
    id: "preview",
    ticketNumber: createTicket(),
    joinedAt: Date.now(),
  });
  const previewQueue = [...state.queue, candidate].map((customer) => ({
    ...customer,
    estimatedServiceMinutes: estimateCustomerServiceMinutes(customer),
  }));
  const predictedWaits = buildPredictedWaits(previewQueue);

  return {
    ticketNumber: candidate.ticketNumber,
    name: candidate.name,
    channel: candidate.channel,
    serviceType: candidate.serviceType,
    partySize: candidate.partySize,
    assistanceRequired: candidate.assistanceRequired,
    estimatedServiceMinutes: previewQueue[previewQueue.length - 1].estimatedServiceMinutes,
    predictedWaitMinutes: predictedWaits[predictedWaits.length - 1],
    queuePosition: previewQueue.length,
  };
}

function buildPredictedWaits(queue) {
  const counterLoads = Array.from({ length: state.serviceCounters }, () => 0);
  const loadFactor = getLoadFactor();

  return queue.map((customer) => {
    const counterIndex = getLightestCounterIndex(counterLoads);
    const predictedWait = Math.max(0, Math.round(counterLoads[counterIndex]));
    counterLoads[counterIndex] += customer.estimatedServiceMinutes * loadFactor;
    return predictedWait;
  });
}

function getLightestCounterIndex(counterLoads) {
  let bestIndex = 0;
  for (let index = 1; index < counterLoads.length; index += 1) {
    if (counterLoads[index] < counterLoads[bestIndex]) {
      bestIndex = index;
    }
  }
  return bestIndex;
}

function estimateCustomerServiceMinutes(customer) {
  const baseline = (state.avgServiceMinutes * 0.7) + (getHistoricalServiceAverage() * 0.3);
  const serviceTypeWeight = {
    "General Inquiry": 1,
    Payment: 0.9,
    "Document Verification": 1.15,
    "Technical Support": 1.35,
  };
  const typeMultiplier = serviceTypeWeight[customer.serviceType] || 1;
  const partyImpact = Math.max(0, customer.partySize - 1) * 0.7;
  const assistanceImpact = customer.assistanceRequired ? 2.2 : 0;
  return roundTo(Math.max(2, (baseline * typeMultiplier) + partyImpact + assistanceImpact), 1);
}

function updateSettings(body) {
  const serviceCounters = Number(body.serviceCounters);
  const avgServiceMinutes = Number(body.avgServiceMinutes);
  const arrivalRatePerHour = Number(body.arrivalRatePerHour);
  const alertsThresholdMinutes = Number(body.alertsThresholdMinutes);

  if (Number.isFinite(serviceCounters) && serviceCounters > 0) {
    state.serviceCounters = Math.max(1, Math.round(serviceCounters));
  }
  if (Number.isFinite(avgServiceMinutes) && avgServiceMinutes > 0) {
    state.avgServiceMinutes = roundTo(avgServiceMinutes, 1);
  }
  if (Number.isFinite(arrivalRatePerHour) && arrivalRatePerHour >= 0) {
    state.arrivalRatePerHour = roundTo(arrivalRatePerHour, 1);
  }
  if (Number.isFinite(alertsThresholdMinutes) && alertsThresholdMinutes >= 1) {
    state.alertsThresholdMinutes = Math.round(alertsThresholdMinutes);
  }

  addActivity(`Updated queue settings for ${state.serviceCounters} active counters.`);
}

function addCustomer(body) {
  const customer = normalizeCustomerDetails(body, {
    id: randomUUID(),
    ticketNumber: createTicket(),
    joinedAt: Date.now(),
  });
  state.queue.push(customer);
  addActivity(`Added ${customer.name} to the live queue.`);
  return customer;
}

function serveNextCustomer() {
  if (!state.queue.length) {
    addActivity("Tried to serve next customer, but the queue was empty.");
    return null;
  }

  const customer = state.queue.shift();
  const waitMinutes = Math.max(1, Math.round((Date.now() - customer.joinedAt) / 60000));
  const serviceMinutes = sampleServiceDuration();
  state.servedCustomers += 1;
  state.servedHistory.push(serviceMinutes);
  state.servedHistory = state.servedHistory.slice(-50);
  addActivity(`Served ${customer.name} after ${waitMinutes} minutes.`);

  return {
    ...customer,
    actualWaitMinutes: waitMinutes,
    serviceMinutes,
    servedAt: Date.now(),
  };
}

function removeCustomer(id) {
  const index = state.queue.findIndex((customer) => customer.id === id);
  if (index === -1) {
    return null;
  }
  const [customer] = state.queue.splice(index, 1);
  addActivity(`Removed ${customer.name} from the queue.`);
  return customer;
}

function normalizeCustomerDetails(body, base = {}) {
  return {
    ...base,
    name: body.name?.trim() || `Guest ${state.queue.length + 1}`,
    partySize: clampInt(body.partySize, 1, 12),
    channel: body.channel?.trim() || "Walk-in",
    serviceType: body.serviceType?.trim() || "General Inquiry",
    assistanceRequired: parseBoolean(body.assistanceRequired),
  };
}

function getLoadFactor() {
  const serviceCapacityPerHour = (60 / state.avgServiceMinutes) * state.serviceCounters;
  const ratio = state.arrivalRatePerHour / Math.max(serviceCapacityPerHour, 1);
  return roundTo(Math.min(2.5, Math.max(0.8, 0.85 + ratio * 0.4)), 2);
}

function getHistoricalServiceAverage() {
  const total = state.servedHistory.reduce((sum, value) => sum + value, 0);
  return roundTo(total / state.servedHistory.length, 1);
}

function getBusiestWindowLabel() {
  const windows = ["09:00 - 11:00", "12:00 - 14:00", "15:00 - 17:00", "18:00 - 20:00"];
  return windows[Math.min(windows.length - 1, Math.floor(getLoadFactor() * 1.5))];
}

function sampleServiceDuration() {
  return Math.max(2, Math.round(getHistoricalServiceAverage() + ((Math.random() * 2.4) - 1.2)));
}

function addActivity(message) {
  state.recentActivity.unshift({ id: randomUUID(), message, timestamp: Date.now() });
  state.recentActivity = state.recentActivity.slice(0, 8);
}

function createTicket() {
  const number = state.queue.length + state.servedCustomers + 1;
  return `Q-${String(number).padStart(3, "0")}`;
}

function clampInt(value, min, max) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number)) {
    return min;
  }
  return Math.max(min, Math.min(max, number));
}

function parseBoolean(value) {
  return value === true || value === "true" || value === "on" || value === 1 || value === "1";
}

function roundTo(value, decimals) {
  return Number(value.toFixed(decimals));
}

function normalizeRequestPath(pathname) {
  const collapsed = pathname.replace(/\/{2,}/g, "/");
  const withoutTrailingSlash = collapsed.replace(/\/+$/, "");
  return withoutTrailingSlash || "/";
}

function handleSse(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(`data: ${JSON.stringify({ event: "connected", state: getDashboardState() })}\n\n`);
  sseClients.add(res);
  req.on("close", () => sseClients.delete(res));
}

function pushSnapshot(event) {
  const payload = JSON.stringify({ event, state: getDashboardState() });
  for (const client of sseClients) {
    client.write(`data: ${payload}\n\n`);
  }
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  if (!chunks.length) {
    return {};
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function serveStatic(requestPath, res) {
  const normalized = requestPath === "/" ? "index.html" : requestPath.replace(/^[/\\]+/, "");
  const resolvedPath = path.resolve(PUBLIC_DIR, path.normalize(normalized));
  const publicRoot = path.resolve(PUBLIC_DIR);

  if (resolvedPath !== publicRoot && !resolvedPath.startsWith(`${publicRoot}${path.sep}`)) {
    return sendJson(res, 403, { ok: false, error: "Forbidden" });
  }

  fs.readFile(resolvedPath, (error, data) => {
    if (error) {
      return sendJson(res, 404, { ok: false, error: "Not found" });
    }
    res.writeHead(200, { "Content-Type": getContentType(resolvedPath) });
    res.end(data);
  });
}

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
  };
  return types[ext] || "application/octet-stream";
}
