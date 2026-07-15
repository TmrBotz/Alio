const express = require("express");
const { MongoClient } = require("mongodb");
const https = require("https");

const app = express();
const PORT = process.env.PORT || 3000;

// ============================================================
// CONFIG
// ============================================================
const DOMAIN_RESOLVER_URL = "https://filmyflynewdomain.tmrbotz.workers.dev/";
const MONGODB_URI         = process.env.MONGODB_URI; // mongodb+srv://...
const DB_NAME             = "filmyfly";
const COLLECTION_NAME     = "posts";
const SIZE_LIMIT_MB       = 2048; // 2GB max

// MongoDB client (reuse connection)
let mongoClient = null;

async function getDb() {
  if (!mongoClient) {
    mongoClient = new MongoClient(MONGODB_URI);
    await mongoClient.connect();
  }
  return mongoClient.db(DB_NAME).collection(COLLECTION_NAME);
}

// ============================================================
// MAIN ENDPOINT: GET /
// ============================================================
app.get("/", async (req, res) => {
  const startTime = Date.now();
  const log = [];

  try {
    // ── Step 1: Current domain resolve ──────────────────────
    log.push("Fetching current domain...");
    const domainData = await fetchJson(DOMAIN_RESOLVER_URL);
    const baseUrl = domainData.current_url;
    log.push(`Domain: ${baseUrl}`);

    // ── Step 2: Homepage scrape ──────────────────────────────
    log.push("Fetching homepage...");
    const homepage = await fetchHtml(baseUrl + "/");
    const posts = parseLatestPosts(homepage, baseUrl);
    log.push(`Latest Movies section mein ${posts.length} posts mile`);

    // ── Step 3: MongoDB se existing IDs fetch ────────────────
    const col = await getDb();
    const existingDocs = await col.find({}, { projection: { post_id: 1, _id: 0 } }).toArray();
    const existingIds = new Set(existingDocs.map(d => d.post_id));
    log.push(`MongoDB mein pehle se ${existingIds.size} posts hain`);

    // ── Step 4: Sirf naye posts filter ──────────────────────
    const newPosts = posts.filter(p => !existingIds.has(p.post_id));
    log.push(`Naye posts: ${newPosts.length}`);

    const saved   = [];
    const skipped = [];
    const failed  = [];

    for (const post of newPosts) {
      try {
        // Step 4a: Post page se linkmake URL
        const postHtml = await fetchHtml(post.post_url);
        const linkMakeUrl = parseLinkMakeUrl(postHtml);

        if (!linkMakeUrl) {
          skipped.push({ post_id: post.post_id, title: post.title, reason: "no_linkmake_url" });
          continue;
        }

        // Step 4b: Linkmake page se filesdl.in/cloud/ links nikalo
        const linkMakePage = await fetchHtml(linkMakeUrl);
        const filesdlLinks = parseFilesdlLinks(linkMakePage);

        // Step 4c: Har filesdl.in/cloud/ page pe jaao → bbbdownload link nikalo
        const downloadLinks = [];
        for (const fl of filesdlLinks) {
          try {
            const filesdlPage = await fetchHtml(fl.filesdl_url);
            const directUrl = parseBbbDownloadLink(filesdlPage);
            if (directUrl) {
              downloadLinks.push({
                quality  : fl.quality,
                size     : fl.size,
                size_mb  : fl.size_mb,
                url      : directUrl
              });
            }
            await sleep(200);
          } catch (e) {
            // ek link fail ho toh skip, baaki continue
          }
        }

        if (downloadLinks.length === 0) {
          skipped.push({ post_id: post.post_id, title: post.title, reason: "no_valid_links_under_2gb" });
          continue;
        }

        // Step 4c: MongoDB mein save
        const doc = {
          post_id       : post.post_id,
          title         : post.title,
          category      : post.category,
          post_url      : post.post_url,
          linkmake_url  : linkMakeUrl,
          download_links: downloadLinks,
          scraped_at    : new Date().toISOString()
        };

        await col.insertOne(doc);
        const { _id, ...cleanDoc } = doc;
        saved.push(cleanDoc);

        // 300ms delay - server pe load na pade
        await sleep(300);

      } catch (err) {
        failed.push({ post_id: post.post_id, title: post.title, error: err.message });
      }
    }

    const timeTaken = ((Date.now() - startTime) / 1000).toFixed(2);

    return res.json({
      success      : true,
      domain       : baseUrl,
      time_taken   : `${timeTaken}s`,
      stats: {
        total_on_page : posts.length,
        already_in_db : existingIds.size,
        new_found     : newPosts.length,
        saved         : saved.length,
        skipped       : skipped.length,
        failed        : failed.length
      },
      new_posts : saved,
      skipped   : skipped,
      failed    : failed,
      log
    });

  } catch (err) {
    return res.status(500).json({
      success: false,
      error  : err.message,
      log
    });
  }
});

// ── Health check ─────────────────────────────────────────────
app.get("/health", (req, res) => {
  res.json({ status: "ok", ts: new Date().toISOString() });
});

// ── Latest saved posts ────────────────────────────────────────
app.get("/latest", async (req, res) => {
  try {
    const col   = await getDb();
    const posts = await col
      .find({}, { projection: { _id: 0 } })
      .sort({ post_id: -1 })
      .limit(50)
      .toArray();
    res.json({ success: true, count: posts.length, posts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================
// HTML PARSERS
// ============================================================

function parseLatestPosts(html, baseUrl) {
  const posts = [];

  // "Latest Movies" section extract karo
  const sectionMatch = html.match(/Latest Movies[\s\S]*?((?:<div class="A10">[\s\S]*?)+?)(?:<br>\s*<center|<div[^>]+id="androidBanner"|<div[^>]+align="center"><h2>Select)/);
  if (!sectionMatch) return posts;

  const section = sectionMatch[1];

  // Har .A10 block se post info nikalo
  const blockRegex = /<div class="A10">[\s\S]*?<a[^>]+href="([^"]*\/page-download\/(\d+)\/[^"]+)"[\s\S]*?<div class="row-title"[^>]*>([^<]+)<\/div>[\s\S]*?<div class="row-badge"[^>]*>([^<]+)<\/div>/g;

  let match;
  const seen = new Set();

  while ((match = blockRegex.exec(section)) !== null) {
    const relUrl   = match[1];
    const postId   = parseInt(match[2], 10);
    const title    = match[3].trim();
    const category = match[4].trim();

    if (seen.has(postId)) continue;
    seen.add(postId);

    const postUrl = relUrl.startsWith("http") ? relUrl : baseUrl + relUrl;
    posts.push({ post_id: postId, title, category, post_url: postUrl });
  }

  // Naye pehle (highest ID = latest)
  posts.sort((a, b) => b.post_id - a.post_id);
  return posts;
}

function parseLinkMakeUrl(html) {
  const match = html.match(/<div class="dlbtn">\s*<a[^>]+href="([^"]+)"/);
  return match ? match[1].trim() : null;
}

// Linkmake page se filesdl.in/cloud/ OR filesdl.in/drive/ links nikalo (2GB limit)
function parseFilesdlLinks(html) {
  const links = [];

  // Pattern: <div class="dlink dl"><a href="https://new1.filesdl.in/cloud/XXX" ...><div class="dll"> Download 510Mb {480p-HEVC}</div>
  const linkRegex = /<div class="dlink dl"><a href="([^"]*filesdl\.in\/(?:cloud|drive)\/[^"]+)"[^>]*><div class="dll">\s*([^<]+)<\/div><\/a><\/div>/g;

  let match;
  while ((match = linkRegex.exec(html)) !== null) {
    const href  = match[1].trim();
    const label = match[2].trim();

    // Size check - 2GB limit
    const sizeMb = extractSizeMb(label);
    if (sizeMb !== null && sizeMb > SIZE_LIMIT_MB) continue;

    links.push({
      filesdl_url : href,
      quality     : extractQuality(label),
      size        : extractSizeLabel(label),
      size_mb     : sizeMb
    });
  }

  return links;
}

// filesdl.in/cloud/ page se bbbdownload.filesdl.in direct link nikalo
function parseBbbDownloadLink(html) {
  // <a href='https://bbbdownload.filesdl.in/fdownload.php?id=...&token=...' class='button'>
  const match = html.match(/href='(https:\/\/bbbdownload\.filesdl\.in\/fdownload\.php[^']+)'\s*class='button'/);
  return match ? match[1].trim() : null;
}

// ============================================================
// SIZE/QUALITY HELPERS
// ============================================================

function extractSizeMb(label) {
  const mb = label.match(/([\d.]+)\s*Mb/i);
  if (mb) return parseFloat(mb[1]);
  const gb = label.match(/([\d.]+)\s*Gb/i);
  if (gb) return parseFloat(gb[1]) * 1024;
  return null;
}

function extractQuality(label) {
  const match = label.match(/\{([^}]+)\}/);
  return match ? match[1].trim() : label.replace(/Download\s*/i, "").trim();
}

function extractSizeLabel(label) {
  const match = label.match(/([\d.]+\s*(?:Mb|Gb))/i);
  return match ? match[1].trim() : "";
}

// ============================================================
// FETCH HELPERS
// ============================================================

function fetchHtml(url) {
  return new Promise((resolve, reject) => {
    const options = {
      headers: {
        "User-Agent"      : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
        "Accept"          : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language" : "en-US,en;q=0.5",
        "Referer"         : "https://www.google.com/"
      }
    };

    https.get(url, options, (res) => {
      // Redirect handle karo
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchHtml(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }

      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => resolve(data));
    }).on("error", reject);
  });
}

function fetchJson(url) {
  return fetchHtml(url).then(text => JSON.parse(text));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ============================================================
// START SERVER
// ============================================================
app.listen(PORT, () => {
  console.log(`✅ FilmyFly Scraper running on port ${PORT}`);
});
