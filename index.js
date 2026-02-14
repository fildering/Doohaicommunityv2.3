import puppeteer from "puppeteer";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseGroupUrls(raw) {
  if (!raw) return [];
  const s = String(raw).trim();

  // JSON array
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const arr = JSON.parse(s);
      return Array.isArray(arr) ? arr.filter(Boolean) : [];
    } catch {
      // fallthrough
    }
  }

  // newline separated
  if (s.includes("\n")) {
    return s
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
  }

  // comma separated
  if (s.includes(",")) {
    return s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  }

  // single
  return [s];
}

function normalizeFbUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname === "www.facebook.com" || u.hostname === "facebook.com") {
      u.hostname = "m.facebook.com";
    } else if (u.hostname.endsWith("facebook.com") && u.hostname !== "m.facebook.com") {
      u.hostname = "m.facebook.com";
    }
    return u.toString();
  } catch {
    return String(url)
      .replace("www.facebook.com", "m.facebook.com")
      .replace("facebook.com", "m.facebook.com");
  }
}

async function applyCookies(page) {
  const raw = process.env.COOKIES_JSON;
  if (!raw) {
    console.log("⚠️ COOKIES_JSON not set");
    return false;
  }

  try {
    const cookies = JSON.parse(raw);
    if (!Array.isArray(cookies) || cookies.length === 0) {
      console.log("⚠️ COOKIES_JSON empty / not array");
      return false;
    }

    // Go to FB domain first, then set cookies
    await page.goto("https://m.facebook.com/", { waitUntil: "domcontentloaded", timeout: 90000 });
    await page.setCookie(...cookies);
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 });

    console.log(`🍪 Cookies applied (${cookies.length})`);
    return true;
  } catch (e) {
    console.log("❌ Cookie parse/apply error:", e?.message || e);
    return false;
  }
}

async function isLoginOrCheckpoint(page) {
  const url = page.url();
  if (url.includes("/login") || url.includes("checkpoint") || url.includes("recover")) return true;

  const text = await page.evaluate(() => (document.body?.innerText || "").toLowerCase()).catch(() => "");
  return (
    text.includes("log in") ||
    text.includes("login") ||
    text.includes("เข้าสู่ระบบ") ||
    text.includes("checkpoint")
  );
}

async function autoScroll(page, rounds = 7) {
  for (let i = 0; i < rounds; i++) {
    await page.evaluate(() => window.scrollBy(0, 1400));
    await sleep(1200);
  }
}

// Robust post extraction for m.facebook group feeds (2025/2026-ish DOM)
async function extractPosts(page, limit = 10) {
  return page.evaluate((LIMIT) => {
    const clean = (t) =>
      (t || "")
        .replace(/\u00a0/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    const isNoise = (t) => {
      const s = t.toLowerCase();
      if (t.length < 80) return true;
      if (s.includes("create new account")) return true;
      if (s.includes("sign up")) return true;
      if (s.includes("cookie")) return true;
      if (s.includes("privacy")) return true;
      if (s.includes("settings")) return true;
      if (s.includes("เข้าสู่ระบบ")) return true;
      if (s.includes("สร้างบัญชีใหม่")) return true;
      return false;
    };

    // 1) Prefer the main feed container
    const feed =
      document.querySelector('[role="feed"]') ||
      document.querySelector('div[data-pagelet*="Feed"]') ||
      document.querySelector('div[data-sigil*="m-feed"]');

    const candidates = [];

    if (feed) {
      // common containers inside feed
      candidates.push(
        ...feed.querySelectorAll("article"),
        ...feed.querySelectorAll('div[role="article"]'),
        ...feed.querySelectorAll('div[data-ft]'),
        ...feed.querySelectorAll('div[data-ad-preview="message"]')
      );
    } else {
      // fallback: scan more broadly (costly but ok for limit=10)
      candidates.push(
        ...document.querySelectorAll("article"),
        ...document.querySelectorAll('div[role="article"]'),
        ...document.querySelectorAll('div[data-ft]'),
        ...document.querySelectorAll('div[data-ad-preview="message"]')
      );
    }

    // If still empty, take big text blocks (last resort)
    if (candidates.length === 0) {
      candidates.push(...document.querySelectorAll("div"));
    }

    const seen = new Set();
    const out = [];

    for (const el of candidates) {
      const text = clean(el?.innerText || "");
      if (!text) continue;
      if (isNoise(text)) continue;

      // Heuristic: posts usually contain time markers in Thai/EN
      const hasTimeHint =
        /(\bmin\b|\bmins\b|\bhr\b|\bhrs\b|\bhour\b|\bhours\b|\bday\b|\bdays\b)/i.test(text) ||
        /(นาที|ชั่วโมง|วัน|เมื่อวาน)/.test(text);

      // Heuristic: group posts often include "ผู้ดูแล/ผู้ดูแลระบบ" or reaction/comment/share labels, but not always
      const hasSocialHint =
        /(ถูกใจ|แสดงความคิดเห็น|แชร์|Like|Comment|Share)/i.test(text) || hasTimeHint;

      if (!hasSocialHint) continue;

      const key = text.slice(0, 140);
      if (seen.has(key)) continue;
      seen.add(key);

      out.push(text);
      if (out.length >= LIMIT) break;
    }

    return out;
  }, limit);
}

async function scrapeGroup(page, rawUrl) {
  const url = normalizeFbUrl(rawUrl);
  console.log("🔎 Scraping:", url);

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90000 });
  await sleep(2000);

  if (await isLoginOrCheckpoint(page)) {
    console.log("⛔ Login/Checkpoint detected:", page.url());
    return { ok: false, reason: "login_or_checkpoint", posts: [] };
  }

  // quick hint: are we seeing "join group" / "request to join" text?
  const pageTextHead = await page
    .evaluate(() => (document.body?.innerText || "").slice(0, 1200))
    .catch(() => "");
  if (/เข้าร่วม|ขอเข้าร่วม|request to join|join group|คุณต้องเข้าร่วมกลุ่ม/i.test(pageTextHead)) {
    console.log("⛔ Looks like not a member / join required.");
    return { ok: false, reason: "not_member_or_join_required", posts: [] };
  }

  await autoScroll(page, 7);

  let posts = await extractPosts(page, 10);

  // Second pass: sometimes posts load after extra wait/scroll
  if (!posts.length) {
    await sleep(2000);
    await autoScroll(page, 5);
    posts = await extractPosts(page, 10);
  }

  console.log("📦 Posts found:", posts.length);

  if (!posts.length) {
    // show minimal diagnostics (safe)
    const title = await page.title().catch(() => "");
    console.log("ℹ️ TITLE:", title);
    console.log("ℹ️ URL NOW:", page.url());

    // Print small text hint for debugging (no secrets)
    const hint = await page
      .evaluate(() => (document.body?.innerText || "").slice(0, 400).replace(/\s+/g, " "))
      .catch(() => "");
    console.log("ℹ️ BODY_HINT:", hint);
  }

  return { ok: posts.length > 0, reason: posts.length ? "ok" : "no_posts_matched_selector", posts };
}

async function run() {
  const GROUP_URLS = parseGroupUrls(process.env.GROUP_URLS);
  if (!GROUP_URLS.length) {
    console.log("❌ GROUP_URLS empty");
    process.exit(1);
  }

  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });

  const page = await browser.newPage();

  await page.setUserAgent(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
  );
  await page.setViewport({ width: 390, height: 844 });

  await applyCookies(page);

  for (const url of GROUP_URLS) {
    try {
      const result = await scrapeGroup(page, url);

      console.log("=================================");
      console.log("URL:", url);
      console.log("STATUS:", result.ok ? "✅ OK" : `❌ ${result.reason}`);
      console.log("Posts:", result.posts.length);

      if (result.posts.length) {
        console.log("Sample (first post, 600 chars):");
        console.log(result.posts[0].slice(0, 600));
      }
      console.log("=================================");
    } catch (e) {
      console.log("💥 Error:", e?.message || e);
    }
  }

  await browser.close();
}

run().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
