import "dotenv/config";

import { chromium, type Browser, type Page } from "playwright";
import { loadContacted, saveContacted } from "./storage.js";

// ─── CONFIG ───────────────────────────────────────────────────────────────────
const CONFIG = {
  // Your login credentials
  username: process.env.EMAIL ?? "YOUR_EMAIL",   // the email you registered with
  password: process.env.PASS ?? "YOUR_PASSWORD", // your password

  // Search filters
  sex: "kobieta",   // "kobieta" = women, "mezczyzna" = men
  minAge: "26",
  maxAge: "38",
  hasChildren: "nie", // "nie" = no, "tak" = yes, "" = any

  // Message to send (transparent about being automated)
  message: `Cześć! 
  Nie wiem czy jeszcze tu zaglądasz. Jeśli tak, to chętnie Cię poznam. Odpowiedz jeśli chcesz. Pozdrawiam!
  `,

  // Delay between sending messages in ms (be polite to the server)
  delayBetweenMessages: 4000,

  // Max profiles to contact per run (set to Infinity for all)
  maxProfiles: Infinity,//50,

  // Dry run: fill textarea but don't click send
  dryRun: false,
};

// ─── HELPERS ──────────────────────────────────────────────────────────────────
const BASE = "https://randki.org";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─── LOGIN ────────────────────────────────────────────────────────────────────
async function login(page: Page): Promise<boolean> {
  console.log("🔐 Logging in…");
  await page.goto(`${BASE}/logowanie.php`, { waitUntil: "networkidle" });

  await page.fill('input[name="email"]', CONFIG.username);
  await page.fill('input[name="pass"]', CONFIG.password);
  await Promise.all([
    page.waitForNavigation({ waitUntil: "networkidle" }),
    page.click('input[type="submit"]'),
  ]);

  const loggedIn = await page.locator("text=Wyloguj").isVisible().catch(() => false);
  if (!loggedIn) {
    console.error("❌ Login failed — check credentials in CONFIG");
    return false;
  }
  console.log("✅ Logged in\n");
  return true;
}

// ─── COLLECT PROFILE IDs FROM ALL RESULT PAGES ────────────────────────────────
async function collectProfileIds(page: Page): Promise<string[]> {
  // Build search URL directly — simpler than submitting the form
  const params = new URLSearchParams({
    s: "1",
    sex: CONFIG.sex,
    minage: CONFIG.minAge,
    maxage: CONFIG.maxAge,
    madzieci: CONFIG.hasChildren,
  });

  const ids = new Set<string>();
  let pageNum = 1;

  let url = `${BASE}/users.php?${params}&page=${pageNum}`;

  while (true) {
  // Params are passed only on first page, subsequent pages are just one param (ex: ?page=3), the rest is stored in cookies
  // url is updated at the end of the loop
    console.log(`  📄 Result page ${pageNum}: ${url}`);
    await page.goto(url, { waitUntil: "networkidle" });

    // Profile links look like: href="user.php?id=572896"
    const pageIds = await page.$$eval(
      'a[href^="user.php?id="]',
      (els) => (els as HTMLAnchorElement[]).map((a) => {
        const m = a.href.match(/id=(\d+)/);
        return m ? m[1] : null;
      }).filter(Boolean) as string[]
    );

    // Deduplicate (each profile appears twice: photo + name link)
    pageIds.forEach((id) => ids.add(id));
    console.log(`     +${new Set(pageIds).size} profiles (total: ${ids.size})`);

    if (pageIds.length === 0) break;

    // Check if "następne" (next) link exists
    //const hasNext = await page.locator('a:has-text("następne")').isVisible().catch(() => false);
    const hasNext = await page.locator(`a[href*="page=${pageNum + 1}"]`).last().isVisible().catch(() => false);
    //console.log(await page.locator(`a[href*="page=${pageNum + 1}"]`).last().count());
    console.log(`     ${hasNext ? "➡️  Next page exists" : "⛔ No next page"}`);
    if (!hasNext) break;

    pageNum++;
    url = `${BASE}/users.php?page=${pageNum}`;
  }

  return [...ids];
}

// ─── SEND MESSAGE TO ONE PROFILE ──────────────────────────────────────────────
async function sendMessage(
  page: Page,
  userId: string,
  dryRun: boolean
): Promise<"sent" | "skipped" | "error" | "limit_reached"> {
  try {
    // Go directly to the write form (skip profile page, saves a request)
    await page.goto(`${BASE}/napisz_form.php?id=${userId}`, { waitUntil: "networkidle" });

    // Check for rate limit message
    const komunikat = page.locator('#komunikat');
    if (await komunikat.isVisible().catch(() => false)) {
      const text = await komunikat.innerText().catch(() => "");
      if (text.includes("Przekroczony limit")) {
        console.log("🚫 Message limit reached — stopping.");
        return "limit_reached";
      }
    }

    // Check we got the message form (not a "not logged in" redirect)
    const textarea = page.locator('textarea[name="message"]');
    const formVisible = await textarea.isVisible().catch(() => false);
    if (!formVisible) {
      console.log(`     ⚠️  No message form for user ${userId} — skipping`);
      return "skipped";
    }

    await textarea.fill(CONFIG.message);

    if (dryRun) {
      console.log(`     🟡  DRY RUN — message NOT sent to user ${userId}`);
      return "sent";
    }

    await Promise.all([
      page.waitForNavigation({ waitUntil: "networkidle", timeout: 10000 }).catch(() => { }),
      page.click('input[value="Wyślij"]'),
    ]);

    console.log(`     ✅  Sent to user ${userId}`);
    return "sent";
  } catch (err) {
    console.error(`     ❌  Error for user ${userId}:`, (err as Error).message);
    return "error";
  }
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log("🤖 randki.org bot starting");
  console.log(`   Sex: ${CONFIG.sex} | Age: ${CONFIG.minAge}–${CONFIG.maxAge} | Has children: ${CONFIG.hasChildren}`);
  console.log(`   Max profiles: ${CONFIG.maxProfiles} | Dry run: ${CONFIG.dryRun}\n`);

  if (CONFIG.username === "YOUR_EMAIL") {
    console.error("❌ Set your credentials in CONFIG before running!");
    process.exit(1);
  }

  const browser: Browser = await chromium.launch({
    headless: false, // keep visible so you can intervene if needed
  });
  const page = await browser.newPage();

  // 1. Login
  const ok = await login(page);
  if (!ok) { await browser.close(); process.exit(1); }

  // 2. Collect profiles
  console.log("🔍 Collecting profile IDs…");
  let allIds = await collectProfileIds(page);
  let previouslyContacted = loadContacted();
  let contactedInThisRun = new Set<string>();

  process.on("SIGINT", () => {
    console.log("\n\n🛑 SIGINT received — saving state and exiting…");
    saveContacted(new Set([...previouslyContacted, ...contactedInThisRun]));
    process.exit(0);
  });
  
  try {
    let ids = allIds.filter(id => !previouslyContacted.has(id));

    console.log(`\n🎯 Found ${allIds.length} profiles total of which ${ids.length} were not contacted`);


    if (ids.length === 0) {
      console.log("No profiles found — nothing to do.");
      await browser.close();
      return;
    }

    ids = ids.slice(0, CONFIG.maxProfiles);
    console.log(`   Will message up to: ${ids.length}\n`);

    // 3. Message each profile
    const stats = { sent: 0, skipped: 0, error: 0 };

    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (id === undefined) {
        continue;
      }

      process.stdout.write(`[${i + 1}/${ids.length}] user ${id} … `);
      const result = await sendMessage(page, id, CONFIG.dryRun);
      if (result === "limit_reached") {
        console.log("Stopping due to message limit reached.");
        break;
      }

      if (!CONFIG.dryRun) contactedInThisRun.add(id);

      stats[result]++;
      await sleep(CONFIG.delayBetweenMessages);
    }

    // 4. Summary
    console.log("\n─── DONE ─────────────────────────────");
    console.log(`✅  Sent    : ${stats.sent}`);
    console.log(`⚠️   Skipped : ${stats.skipped}`);
    console.log(`❌  Errors  : ${stats.error}`);
  } finally {
    //if (contactedInThisRun.size > 0) {
      console.log("\n\nsaving state and exiting…");
      saveContacted(new Set([...previouslyContacted, ...contactedInThisRun]));
    //}
    await browser.close();
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
