import { getModels, getNetworkStatus } from "./services/api.js";
import { createEgressBadge } from "./components/egressBadge.js";
import { createModelChip } from "./components/modelChip.js";
import { renderLoginPage } from "./pages/loginPage.js";
import { renderWorkbenchPage } from "./pages/workbenchPage.js";
import { renderAuditPage } from "./pages/auditPage.js";
import { renderModelsPage } from "./pages/modelsPage.js";

const SESSION_KEY = "localcodex.session";
const POLL_INTERVAL_MS = 8000;

const ROUTES = {
  workbench: "Workbench",
  audit: "Audit Proof",
  models: "Models",
};

const state = {
  session: loadSession(),
  route: "workbench",
  networkStatus: null,
  modelInfo: null,
  daemonOffline: false,
  pollTimer: null,
};

const appRoot = document.getElementById("app");
let headerMetaContainer = null;
let offlineBannerEl = null;

function loadSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.token) return parsed;
    return null;
  } catch {
    return null;
  }
}

function saveSession(session) {
  state.session = session;
  try {
    if (session) {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } else {
      sessionStorage.removeItem(SESSION_KEY);
    }
  } catch {
    // ignore storage errors in restricted contexts
  }
}

function stopPolling() {
  if (state.pollTimer !== null) {
    window.clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function updateHeaderTelemetry() {
  if (!headerMetaContainer) return;
  headerMetaContainer.replaceChildren();

  headerMetaContainer.appendChild(createEgressBadge(state.networkStatus));
  headerMetaContainer.appendChild(createModelChip(state.modelInfo));

  if (state.session) {
    const userChip = document.createElement("div");
    userChip.className = "user-chip";

    const nameEl = document.createElement("span");
    nameEl.className = "user-chip__name";
    nameEl.textContent = String(state.session.username || "operator");
    userChip.appendChild(nameEl);

    const roleEl = document.createElement("span");
    roleEl.className = "role-badge";
    roleEl.textContent = String(state.session.role || "engineer");
    userChip.appendChild(roleEl);

    headerMetaContainer.appendChild(userChip);
  }

  if (offlineBannerEl) {
    offlineBannerEl.hidden = !state.daemonOffline;
  }
}

async function pollTelemetry() {
  let failed = false;
  try {
    state.networkStatus = await getNetworkStatus();
  } catch {
    state.networkStatus = null;
    failed = true;
  }

  try {
    state.modelInfo = await getModels();
  } catch {
    state.modelInfo = null;
    failed = true;
  }

  state.daemonOffline = failed;
  updateHeaderTelemetry();
}

function startPolling() {
  stopPolling();
  pollTelemetry();
  state.pollTimer = window.setInterval(pollTelemetry, POLL_INTERVAL_MS);
}

function handleLogin(session) {
  saveSession(session);
  state.route = "workbench";
  renderApp();
  startPolling();
}

function handleSignOut() {
  stopPolling();
  saveSession(null);
  state.networkStatus = null;
  state.modelInfo = null;
  state.daemonOffline = false;
  headerMetaContainer = null;
  offlineBannerEl = null;
  renderApp();
}

function renderActivePage(contentHost) {
  contentHost.replaceChildren();

  if (state.route === "workbench") {
    const view = renderWorkbenchPage({
      session: state.session,
      onTaskStateChange: () => {
        pollTelemetry();
      },
    });
    if (view instanceof Node) contentHost.appendChild(view);
    return;
  }

  if (state.route === "audit") {
    const view = renderAuditPage({ session: state.session });
    if (view instanceof Node) contentHost.appendChild(view);
    return;
  }

  if (state.route === "models") {
    const view = renderModelsPage();
    if (view instanceof Node) contentHost.appendChild(view);
  }
}

function renderApp() {
  if (!appRoot) return;
  appRoot.replaceChildren();

  if (!state.session) {
    const loginView = renderLoginPage({ onLogin: handleLogin });
    if (loginView instanceof Node) {
      appRoot.appendChild(loginView);
    }
    return;
  }

  const shell = document.createElement("div");
  shell.className = "sovereign-shell";

  // Sidebar
  const sidebar = document.createElement("aside");
  sidebar.className = "sidebar";

  const brand = document.createElement("div");
  brand.className = "brand-mark";

  const emblem = document.createElement("div");
  emblem.className = "brand-mark__emblem";
  emblem.textContent = "LC";
  brand.appendChild(emblem);

  const brandText = document.createElement("div");
  const brandTitle = document.createElement("div");
  brandTitle.className = "brand-mark__title";
  brandTitle.textContent = "LocalCodex";
  brandText.appendChild(brandTitle);

  const brandSub = document.createElement("div");
  brandSub.className = "brand-mark__subtitle";
  brandSub.textContent = "MRPL · PS 26117";
  brandText.appendChild(brandSub);
  brand.appendChild(brandText);
  sidebar.appendChild(brand);

  const navList = document.createElement("nav");
  navList.className = "nav-list";
  navList.setAttribute("aria-label", "Primary navigation");

  for (const [routeKey, label] of Object.entries(ROUTES)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `nav-btn${state.route === routeKey ? " is-active" : ""}`;
    btn.textContent = label;
    btn.addEventListener("click", () => {
      if (state.route === routeKey) return;
      state.route = routeKey;
      renderApp();
      updateHeaderTelemetry();
    });
    navList.appendChild(btn);
  }
  sidebar.appendChild(navList);

  const footer = document.createElement("div");
  footer.className = "nav-footer";

  const signOutBtn = document.createElement("button");
  signOutBtn.type = "button";
  signOutBtn.className = "nav-btn nav-btn--danger";
  signOutBtn.textContent = "Sign Out";
  signOutBtn.addEventListener("click", handleSignOut);
  footer.appendChild(signOutBtn);

  const metaNote = document.createElement("div");
  metaNote.className = "sidebar-meta";
  metaNote.textContent = "Mode: Sovereign Air-Gap";
  footer.appendChild(metaNote);

  sidebar.appendChild(footer);
  shell.appendChild(sidebar);

  // Main column
  const mainCol = document.createElement("div");
  mainCol.className = "shell-main";

  const topbar = document.createElement("header");
  topbar.className = "topbar";

  const titleGroup = document.createElement("div");
  titleGroup.className = "topbar-title-group";
  const pageTitle = document.createElement("h1");
  pageTitle.className = "topbar-title";
  pageTitle.textContent = ROUTES[state.route] || "Workbench";
  titleGroup.appendChild(pageTitle);
  topbar.appendChild(titleGroup);

  headerMetaContainer = document.createElement("div");
  headerMetaContainer.className = "topbar-meta";
  topbar.appendChild(headerMetaContainer);
  mainCol.appendChild(topbar);

  offlineBannerEl = document.createElement("div");
  offlineBannerEl.className = "offline-banner";
  offlineBannerEl.hidden = !state.daemonOffline;

  const offlineMsg = document.createElement("span");
  offlineMsg.textContent =
    "Local daemon unreachable. Telemetry will retry automatically when the backend is online.";
  offlineBannerEl.appendChild(offlineMsg);

  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "btn btn--ghost";
  retryBtn.textContent = "Retry";
  retryBtn.addEventListener("click", () => pollTelemetry());
  offlineBannerEl.appendChild(retryBtn);
  mainCol.appendChild(offlineBannerEl);

  const contentHost = document.createElement("main");
  contentHost.className = "main-content";
  renderActivePage(contentHost);
  mainCol.appendChild(contentHost);

  shell.appendChild(mainCol);
  appRoot.appendChild(shell);

  updateHeaderTelemetry();
}

renderApp();
if (state.session) {
  startPolling();
}
