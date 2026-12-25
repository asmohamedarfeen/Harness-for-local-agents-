/**
 * Login page for LocalCodex Sovereign Workbench.
 * Authenticates against the local daemon using username and role.
 */
import { getApiBaseUrl, login, setApiBaseUrl } from "../services/api.js";

const ROLES = [
  { value: "engineer", label: "Engineer (Run Tasks & Workers)" },
  { value: "admin", label: "Admin (Full Access + Audit Chain)" },
  { value: "reviewer", label: "Reviewer (Read-Only + Audit Chain)" },
];

/**
 * Helper to create an element with optional className and textContent.
 * @param {string} tag
 * @param {object} [opts]
 * @returns {HTMLElement}
 */
function el(tag, opts = {}) {
  const node = document.createElement(tag);
  if (opts.className) {
    node.className = opts.className;
  }
  if (opts.text !== undefined) {
    node.textContent = String(opts.text);
  }
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      if (v !== undefined && v !== null) {
        node.setAttribute(k, String(v));
      }
    }
  }
  return node;
}

/**
 * Render the sovereign login view.
 * @param {object} params
 * @param {function(object): void} params.onLogin Callback invoked with session payload on sign-in.
 * @returns {HTMLElement}
 */
export function renderLoginPage({ onLogin }) {
  const wrapper = el("section", { className: "page login-page" });
  const card = el("div", { className: "card login-card" });

  const header = el("div", { className: "card-header" });
  const badge = el("span", {
    className: "badge badge-success",
    text: "AIR-GAPPED LOCAL ONLY",
  });
  const title = el("h1", { className: "login-title", text: "LocalCodex Workbench" });
  const subtitle = el("p", {
    className: "muted-text",
    text: "Sovereign On-Premise Agentic AI (MRPL PS 26117). Sign in to your local daemon session.",
  });
  header.append(badge, title, subtitle);

  const form = el("form", { className: "form-stack", attrs: { novalidate: "true" } });

  // Username field
  const userGroup = el("div", { className: "form-group" });
  const userLabel = el("label", {
    className: "form-label",
    text: "Operator Username",
    attrs: { for: "login-username" },
  });
  const userInput = el("input", {
    className: "form-input",
    attrs: {
      id: "login-username",
      name: "username",
      type: "text",
      autocomplete: "username",
      placeholder: "e.g. refinery.eng",
      required: "true",
      value: "operator",
    },
  });
  userGroup.append(userLabel, userInput);

  // Role selector
  const roleGroup = el("div", { className: "form-group" });
  const roleLabel = el("label", {
    className: "form-label",
    text: "Access Role",
    attrs: { for: "login-role" },
  });
  const roleSelect = el("select", {
    className: "form-select",
    attrs: { id: "login-role", name: "role" },
  });
  for (const r of ROLES) {
    const opt = el("option", { text: r.label, attrs: { value: r.value } });
    roleSelect.append(opt);
  }
  roleGroup.append(roleLabel, roleSelect);

  // Local API URL field
  const urlGroup = el("div", { className: "form-group" });
  const urlLabel = el("label", {
    className: "form-label",
    text: "Local Daemon API URL",
    attrs: { for: "login-api-url" },
  });
  const urlInput = el("input", {
    className: "form-input mono",
    attrs: {
      id: "login-api-url",
      name: "apiBaseUrl",
      type: "url",
      spellcheck: "false",
      value: getApiBaseUrl(),
    },
  });
  const urlHint = el("span", {
    className: "form-hint",
    text: "Must point to a loopback or private on-premise daemon (no external hosts).",
  });
  urlGroup.append(urlLabel, urlInput, urlHint);

  // Error banner
  const errorBox = el("div", {
    className: "alert alert-danger hidden",
    attrs: { role: "alert", "aria-live": "polite" },
  });

  // Submit button
  const submitBtn = el("button", {
    className: "btn btn-primary btn-block",
    text: "Sign In",
    attrs: { type: "submit" },
  });

  form.append(userGroup, roleGroup, urlGroup, errorBox, submitBtn);

  function showError(message) {
    errorBox.textContent = message;
    errorBox.classList.remove("hidden");
  }

  function clearError() {
    errorBox.textContent = "";
    errorBox.classList.add("hidden");
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearError();

    const username = userInput.value.trim();
    const role = roleSelect.value;
    const apiUrl = urlInput.value.trim();

    if (!username) {
      showError("Please enter an operator username.");
      userInput.focus();
      return;
    }

    if (!apiUrl) {
      showError("Please provide a valid local daemon API URL.");
      urlInput.focus();
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = "Signing in...";

    try {
      setApiBaseUrl(apiUrl);
      const data = await login(username, role);
      const session = {
        username: data.username || username,
        role: data.role || role,
        token: data.token || data.access_token || "",
        ...data,
      };
      if (typeof onLogin === "function") {
        onLogin(session);
      }
    } catch (err) {
      const msg =
        err && err.message ? err.message : "Unable to reach the local daemon.";
      showError(`Sign-in failed: ${msg}`);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Sign In";
    }
  });

  card.append(header, form);
  wrapper.append(card);
  return wrapper;
}
