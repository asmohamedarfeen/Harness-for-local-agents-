import { expect, test } from "@playwright/test";

const FRONTEND_URL = process.env.LC_FRONTEND_URL || "http://127.0.0.1:5173";
const API_URL = process.env.LC_API_URL || "http://127.0.0.1:8080";
const USERNAME = process.env.LC_TEST_USER || "admin";
const PASSWORD = process.env.LC_TEST_PASSWORD || "TestAdminPass#123";

function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "data:" || parsed.protocol === "blob:") {
      return true;
    }
    return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

test("login, navigate all views with zero external requests, and logout", async ({
  page,
}) => {
  const nonLoopbackRequests = [];

  page.on("request", (req) => {
    const url = req.url();
    if (!isLoopbackUrl(url)) {
      nonLoopbackRequests.push(url);
    }
  });

  await page.goto(FRONTEND_URL, { waitUntil: "networkidle" });

  // Configure daemon URL and sign in.
  await page.locator("#login-api-url").fill(API_URL);
  await page.locator("#login-username").fill(USERNAME);
  const passwordInput = page.locator("#login-password");
  if (await passwordInput.isVisible()) {
    await passwordInput.fill(PASSWORD);
  }
  await page.getByRole("button", { name: /Sign in/i }).click();

  // Wait for primary navigation shell after login.
  const nav = page.getByRole("navigation", { name: "Primary" });
  await expect(nav).toBeVisible();

  // Navigate across all 6 core views.
  const views = [
    { label: "Workbench", heading: "Workbench" },
    { label: "Knowledge", heading: "Knowledge" },
    { label: "OCR Studio", heading: "OCR Studio" },
    { label: "Sandbox", heading: "Sandbox" },
    { label: "Models", heading: "Models" },
    { label: "Audit", heading: "Audit" },
  ];

  for (const view of views) {
    await nav.getByRole("button", { name: new RegExp(view.label, "i") }).click();
    await expect(page.locator("header")).toContainText(view.heading);
  }

  // Verify zero non-loopback network requests were issued.
  expect(
    nonLoopbackRequests,
    `Unexpected non-loopback requests: ${nonLoopbackRequests.join(", ")}`,
  ).toEqual([]);

  // Sign out and confirm return to login screen.
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: /Sign in/i })).toBeVisible();
});
