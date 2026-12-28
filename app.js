const express = require("express");
const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");

const app = express();
const port = process.env.PORT || 3000;
const cache = new Map();
const requestWindows = new Map();
const cacheTtlMs = 5 * 60 * 1000;
let sitemapCache = { body: "", expires: 0 };
const repoLanguages = new Set(["JavaScript", "TypeScript", "Python", "Go", "Rust", "Java"]);
let githubTokenSource = process.env.GITHUB_TOKEN ? "environment" : "not configured";
let githubTokenRejected = false;
let seoOverridesWarningLogged = false;

function loadLocalEnv() {
    for (const fileName of [".env", ".env.local"]) {
        const filePath = path.join(__dirname, fileName);
        if (!fs.existsSync(filePath)) continue;
        const lines = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
        for (const line of lines) {
            const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
            if (!match) continue;
            let value = match[2];
            if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
                value = value.slice(1, -1);
            } else {
                value = value.replace(/\s+#.*$/, "").trim();
            }
            if (match[1] === "GITHUB_TOKEN") {
                process.env.GITHUB_TOKEN = value;
                githubTokenSource = value ? fileName : "not configured";
            } else if (!process.env[match[1]] || !process.env[match[1]].trim()) {
                process.env[match[1]] = value;
            }
        }
    }
}

loadLocalEnv();

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.use(express.json({ limit: "8kb" }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1d" }));

function textParam(value, maxLength = 100) {
    return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function applySeoOverride(seo, section, itemKey) {
    let overrides;
    try {
        overrides = JSON.parse(fs.readFileSync(path.join(__dirname, "seo-overrides.json"), "utf8"));
    } catch (error) {
        if (!seoOverridesWarningLogged) {
            console.warn("Could not read seo-overrides.json:", error.message);
            seoOverridesWarningLogged = true;
        }
        return seo;
    }

    const sectionEntries = overrides?.[section];
    if (!sectionEntries || typeof sectionEntries !== "object" || Array.isArray(sectionEntries)) return seo;
    const normalizedKey = itemKey.toLowerCase();
    const entry = Object.entries(sectionEntries).find(([key]) => key.toLowerCase() === normalizedKey)?.[1];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return seo;

    const result = { ...seo, schema: { ...(seo.schema || {}) } };
    const copyText = (field, maxLength, target = field) => {
        const value = textParam(entry[field], maxLength);
        if (value) result[target] = value;
    };
    copyText("title", 120);
    copyText("description", 320);
    copyText("ogTitle", 120);
    copyText("ogDescription", 320);
    copyText("twitterTitle", 120);
    copyText("twitterDescription", 320);
    copyText("imageAlt", 160);
    copyText("schemaName", 160);
    copyText("schemaDescription", 320);

    for (const field of ["image", "ogImage", "twitterImage"]) {
        const value = textParam(entry[field], 1000);
        if (!value) continue;
        if (value.startsWith("/") && !value.startsWith("//")) {
            result[field] = value;
            if (field === "image") result.image = value;
            continue;
        }
        try {
            const imageUrl = new URL(value);
            if (imageUrl.protocol === "https:") result[field] = imageUrl.href;
        } catch {
            // Ignore invalid manual image URLs and keep the generated image.
        }
    }
    result.ogImage ||= result.image;
    result.twitterImage ||= result.image;
    result.ogTitle ||= result.title;
    result.ogDescription ||= result.description;
    result.twitterTitle ||= result.ogTitle;
    result.twitterDescription ||= result.ogDescription;
    result.imageAlt ||= `${result.title} on OLIO`;

    const canonical = textParam(entry.canonical, 1000);
    if (canonical) {
        try {
            const canonicalUrl = new URL(canonical);
            if (["http:", "https:"].includes(canonicalUrl.protocol)) result.canonical = canonicalUrl.href;
        } catch {
            // Ignore invalid canonical URLs and preserve the generated page URL.
        }
    }

    const robots = textParam(entry.robots, 50).toLowerCase();
    if (["index,follow", "index,follow,max-image-preview:large", "noindex,follow", "noindex,nofollow"].includes(robots)) result.robots = robots;
    const twitterCard = textParam(entry.twitterCard, 40).toLowerCase();
    if (["summary", "summary_large_image"].includes(twitterCard)) result.twitterCard = twitterCard;
    if (Array.isArray(entry.keywords)) {
        result.keywords = entry.keywords.map(word => textParam(word, 60)).filter(Boolean).slice(0, 20);
    }

    result.schema.name = result.schemaName || result.schema.name || result.title;
    result.schema.description = result.schemaDescription || result.description;
    result.schema.url = result.canonical;
    if (result.keywords) result.schema.keywords = result.keywords;
    if (result.image) {
        result.schema.image = result.image;
        if (result.schema.mainEntity && typeof result.schema.mainEntity === "object") result.schema.mainEntity.image = result.image;
    }
    if (result.schema.mainEntity && typeof result.schema.mainEntity === "object") {
        result.schema.mainEntity.description = result.schemaDescription || result.description;
        result.schema.mainEntity.url = result.canonical;
    }
    return result;
}

function enforceRateLimit(req, res, action, maximum, windowMs) {
    const now = Date.now();
    const key = `${action}:${req.ip || req.socket.remoteAddress || "unknown"}`;
    let window = requestWindows.get(key);
    if (!window || now - window.startedAt >= windowMs) {
        window = { startedAt: now, count: 0 };
    }
    if (window.count >= maximum) {
        res.status(429).json({ error: "Too many requests. Please try again later." });
        return false;
    }
    window.count += 1;
    requestWindows.set(key, window);
    if (requestWindows.size > 5000) {
        for (const [entry, value] of requestWindows) {
            if (now - value.startedAt >= windowMs) requestWindows.delete(entry);
        }
    }
    return true;
}

function getEmailTransporter() {
    const user = (process.env.SMTP_USER || "").trim();
    const password = (process.env.SMTP_APP_PASSWORD || "").replace(/\s/g, "");
    if (!user || !password) return null;
    return nodemailer.createTransport({
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        auth: { user, pass: password },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 20000
    });
}

async function sendOlioEmail({ subject, text, replyTo }) {
    const transporter = getEmailTransporter();
    const to = (process.env.SMTP_TO || "").trim();
    if (!transporter || !to) throw new Error("Gmail SMTP is not configured. Set SMTP_USER, SMTP_APP_PASSWORD, and SMTP_TO.");
    return transporter.sendMail({
        from: `OLIO <${process.env.SMTP_USER.trim()}>`,
        to,
        ...(replyTo ? { replyTo } : {}),
        subject,
        text
    });
}

function boundedPage(value) {
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) ? Math.min(100, Math.max(1, parsed)) : 1;
}

async function githubJson(url) {
    const cached = cache.get(url);
    if (cached && cached.expires > Date.now()) return cached.value;

    const headers = {
        Accept: "application/vnd.github+json",
        "User-Agent": "OLIO-GitHub-Explorer"
    };
    const token = githubTokenRejected ? "" : (process.env.GITHUB_TOKEN || "").trim().replace(/^Bearer\s+/i, "");
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    let response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(9000)
    });
    if (response.status === 401 && token) {
        githubTokenRejected = true;
        delete headers.Authorization;
        console.warn("GitHub rejected the configured token; retrying public API requests without authentication.");
        response = await fetch(url, { headers, signal: AbortSignal.timeout(9000) });
    }
    if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.message || `GitHub returned HTTP ${response.status}`);
    }
    const value = await response.json();
    cache.set(url, { value, expires: Date.now() + cacheTtlMs });
    return value;
}

function githubErrorMessage(error) {
    if (/bad credentials|unauthorized|\b401\b/i.test(error.message)) {
        return "GitHub rejected GITHUB_TOKEN. Check that the token is active and contains only the token value, then restart OLIO.";
    }
    if (/rate limit/i.test(error.message)) {
        return "GitHub's API rate limit was reached. Set a valid GITHUB_TOKEN in .env or the server environment, then restart OLIO.";
    }
    return error.message;
}

function makePageUrl(pathname, params, nextPage) {
    const query = new URLSearchParams();
    if (params.q) query.set("q", params.q);
    if (params.language) query.set("language", params.language);
    if (params.sort && params.sort !== "stars") query.set("sort", params.sort);
    if (nextPage > 1) query.set("page", String(nextPage));
    const suffix = query.toString();
    return `${pathname}${suffix ? `?${suffix}` : ""}`;
}

function makeSeo(req, pathname, params, title, description, page, pageCount, schemaName) {
    const configuredBase = (process.env.SITE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
    const canonical = new URL(makePageUrl(pathname, params, page), `${configuredBase}/`).toString();
    const pageLink = number => new URL(makePageUrl(pathname, params, number), `${configuredBase}/`).toString();
    return {
        title,
        description,
        canonical,
        image: `${configuredBase}/logo.png`,
        prev: page > 1 ? pageLink(page - 1) : null,
        next: page < pageCount ? pageLink(page + 1) : null,
        schema: {
            "@context": "https://schema.org",
            "@type": "CollectionPage",
            name: schemaName,
            description,
            url: canonical,
            isPartOf: { "@type": "WebSite", name: "OLIO", url: `${configuredBase}/` }
        }
    };
}

function makeHomeSeo(req) {
    const base = (process.env.SITE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
    const title = "Discover Developers and GitHub Projects | OLIO";
    const description = "Discover developers, explore open source GitHub repositories, and promote your freelance service or project on OLIO.";
    return {
        title,
        description,
        canonical: `${base}/`,
        image: `${base}/logo.png`,
        schema: {
            "@context": "https://schema.org",
            "@type": "WebSite",
            name: "OLIO",
            url: `${base}/`,
            description
        }
    };
}

function summarizeReadme(markdown) {
    return String(markdown || "")
        .replace(/^---\s*$[\s\S]*?^---\s*$/m, "")
        .replace(/```[\s\S]*?```/g, " ")
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !line.startsWith("<!--") && !line.startsWith("!["))
        .slice(0, 8)
        .join(" ")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/!?\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[`*_~>#]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 520);
}

function chooseSponsoredAd(user, technologies) {
    let ads = [];
    try {
        const filePath = path.join(__dirname, "ads.json");
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (!Array.isArray(parsed)) return null;
        ads = parsed.filter(ad => {
            if (!ad || typeof ad.name !== "string" || !ad.name.trim() || typeof ad.serviceName !== "string" || !ad.serviceName.trim() || typeof ad.redirectUrl !== "string") return false;
            try {
                return ["http:", "https:"].includes(new URL(ad.redirectUrl).protocol)
                    && (!ad.image || (typeof ad.image === "string" && (ad.image.startsWith("/") || ["http:", "https:"].includes(new URL(ad.image).protocol))));
            } catch {
                return false;
            }
        });
    } catch {
        return null;
    }
    if (!ads.length) return null;

    const profileText = [user.name, user.login, user.bio, user.company, ...technologies]
        .filter(Boolean).join(" ").toLowerCase();
    const matching = ads.filter(ad => {
        const terms = [ad.serviceName, ...(Array.isArray(ad.keywords) ? ad.keywords : [])]
            .map(term => String(term).trim().toLowerCase()).filter(term => term.length >= 3);
        return terms.some(term => profileText.includes(term));
    });
    const pool = matching.length ? matching : ads;
    return pool[Math.floor(Math.random() * pool.length)];
}

app.post("/api/ad-click", (req, res) => {
    if (!enforceRateLimit(req, res, "ad-click", 30, 60 * 1000)) return;
    const adName = textParam(req.body?.ad_name, 100);
    const serviceName = textParam(req.body?.service_name, 120);
    const sourcePage = textParam(req.body?.source_page, 300);
    let destinationUrl;
    try {
        destinationUrl = new URL(textParam(req.body?.destination_url, 1000));
        if (!["http:", "https:"].includes(destinationUrl.protocol)) throw new Error("Invalid destination");
    } catch {
        return res.status(400).json({ accepted: false });
    }
    if (!adName || !serviceName) return res.status(400).json({ accepted: false });

    // Accept the click immediately; mail delivery continues on the server even if the visitor closes the tab.
    res.status(202).json({ accepted: true });
    const clickDetails = {
        name: "OLIO sponsored ad click",
        promotion_type: "Sponsored advertisement click",
        ad_name: adName,
        service_name: serviceName,
        source_page: sourcePage,
        destination_url: destinationUrl.href,
        clicked_at: new Date().toISOString(),
        _subject: `OLIO ad click: ${serviceName}`,
        _template: "table",
        _captcha: "false",
        _honey: ""
    };
    sendOlioEmail({
        subject: clickDetails._subject,
        text: Object.entries(clickDetails).filter(([key]) => !key.startsWith("_")).map(([key, value]) => `${key.replaceAll("_", " ")}: ${value}`).join("\n")
    }).catch(error => console.error("Sponsored ad click email failed:", error.message));
});

app.post("/api/promotion-request", async (req, res) => {
    if (!enforceRateLimit(req, res, "promotion-request", 5, 60 * 60 * 1000)) return;
    const type = req.body?.promotion_type === "repository" ? "repository" : "service";
    const name = textParam(req.body?.name, 90);
    const email = textParam(req.body?.email, 254);
    const headline = textParam(req.body?.headline, 100);
    const workLink = textParam(req.body?.work_link, 500);
    const message = textParam(req.body?.message, 700);
    if (textParam(req.body?._honey, 200)) return res.status(400).json({ error: "Invalid request." });
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !headline || !message) {
        return res.status(400).json({ error: "Please check the required fields and try again." });
    }
    try {
        const url = new URL(workLink);
        if (!["http:", "https:"].includes(url.protocol)) throw new Error("Invalid link");
    } catch {
        return res.status(400).json({ error: "Please enter a valid HTTP or HTTPS link." });
    }

    try {
        await sendOlioEmail({
            subject: `New OLIO ${type} promotion request: ${headline}`,
            replyTo: email,
            text: [
                `Promotion type: ${type}`,
                `Name: ${name}`,
                `Email: ${email}`,
                `Headline: ${headline}`,
                `Link: ${workLink}`,
                "",
                "Description:",
                message
            ].join("\n")
        });
        return res.json({ success: true });
    } catch (error) {
        console.error("Promotion request email failed:", error.message);
        return res.status(503).json({ error: "Email delivery is not available right now. Please try again shortly." });
    }
});

app.get("/", (req, res) => res.render("home", { seo: makeHomeSeo(req) }));

function promotionPageSeo(req) {
    const base = (process.env.SITE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
    const canonical = `${base}/promote`;
    const description = "Promote your developer profile, open source repository, or freelance service to people exploring the OLIO developer community.";
    return {
        title: "Promote Your Work, GitHub Repo or Developer Profile | OLIO",
        description,
        canonical,
        image: `${base}/logo.png`,
        schema: {
            "@context": "https://schema.org",
            "@type": "WebPage",
            name: "Promote your work on OLIO",
            description,
            url: canonical
        }
    };
}

app.get("/promote", (req, res) => res.render("promote", { seo: promotionPageSeo(req) }));

app.get("/about", (req, res) => {
    const base = (process.env.SITE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
    const title = "About OLIO | Discover Developers and Open Source Projects";
    const description = "Learn how OLIO helps people discover developers, explore GitHub projects, and share work with the developer community.";
    const seo = {
        title,
        description,
        canonical: `${base}/about`,
        image: `${base}/logo.png`,
        schema: {
            "@context": "https://schema.org",
            "@type": "AboutPage",
            name: "About OLIO",
            description,
            url: `${base}/about`,
            isPartOf: { "@type": "WebSite", name: "OLIO", url: `${base}/` }
        }
    };
    res.render("about", { seo });
});

app.get("/repos", async (req, res) => {
    const query = textParam(req.query.q);
    const requestedLanguage = textParam(req.query.language, 30);
    const language = repoLanguages.has(requestedLanguage) ? requestedLanguage : "";
    const sort = req.query.sort === "updated" ? "updated" : "stars";
    const page = boundedPage(req.query.page);
    const params = { q: query, language, sort };
    const title = `${query ? `${query} GitHub repositories` : language ? `${language} GitHub repositories` : sort === "updated" ? "Recently Updated GitHub Repositories" : "Explore GitHub Repositories"} | OLIO`;
    const description = query
        ? `Search GitHub repositories for ${query}. Explore open source projects, tools, and developer libraries on OLIO.`
        : language
            ? `Explore popular ${language} open source repositories on GitHub and discover useful developer projects on OLIO.`
            : sort === "updated"
                ? "Browse recently updated open source GitHub repositories and discover active developer projects on OLIO."
                : "Explore popular open source GitHub repositories by language, discover useful projects, and find your next developer tool.";
    const searchTerms = [query, language && `language:${language}`, !query && sort === "stars" && "stars:>100", !query && !language && sort === "updated" && "is:public"].filter(Boolean).join(" ");
    const searchUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(searchTerms)}&sort=${sort}&order=desc&per_page=12&page=${page}`;

    try {
        const data = await githubJson(searchUrl);
        const pageCount = Math.max(1, Math.min(84, Math.ceil((data.total_count || 0) / 12)));
        res.render("repos", {
            query,
            language,
            page,
            repositories: data.items || [],
            resultCount: data.total_count || 0,
            pageCount,
            error: "",
            pageUrl: nextPage => makePageUrl("/repos", params, nextPage),
            categoryUrl: value => makePageUrl("/repos", { q: query, language: value, sort }, 1),
            seo: makeSeo(req, "/repos", params, title, description, page, pageCount, "Open Source GitHub Repositories")
        });
    } catch (error) {
        res.status(503).render("repos", {
            query,
            language,
            page,
            repositories: [],
            resultCount: 0,
            pageCount: 1,
            error: githubErrorMessage(error),
            pageUrl: nextPage => makePageUrl("/repos", params, nextPage),
            categoryUrl: value => makePageUrl("/repos", { q: query, language: value, sort }, 1),
            seo: makeSeo(req, "/repos", params, title, description, page, 1, "Open Source GitHub Repositories")
        });
    }
});

app.get("/repos/:owner/:name/download", async (req, res) => {
    const owner = textParam(req.params.owner, 39);
    const name = textParam(req.params.name, 100);
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name)) {
        return res.status(404).send("Repository not found");
    }
    try {
        const repository = await githubJson(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`);
        return res.redirect(302, repository.zipball_url);
    } catch {
        return res.status(502).send("GitHub could not prepare this repository download.");
    }
});

app.get("/repos/:owner/:name", async (req, res) => {
    const owner = textParam(req.params.owner, 39);
    const name = textParam(req.params.name, 100);
    const valid = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(name);
    const pathname = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    const fallbackTitle = "Repository not found | OLIO";
    const fallbackDescription = "Explore GitHub open source repositories on OLIO.";
    if (!valid) {
        const seo = makeSeo(req, pathname, {}, fallbackTitle, fallbackDescription, 1, 1, "GitHub repository");
        seo.schema = { "@context": "https://schema.org", "@type": "WebPage", name: fallbackTitle, description: fallbackDescription, url: seo.canonical };
        return res.status(404).render("repo-detail", { notFound: true, repository: null, languages: [], contents: [], readme: "", error: "This repository address is not valid.", seo });
    }

    try {
        const apiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
        const repository = await githubJson(apiBase);
        const [languageResult, contentResult, readmeResult] = await Promise.allSettled([
            githubJson(`${apiBase}/languages`),
            githubJson(`${apiBase}/contents?ref=${encodeURIComponent(repository.default_branch)}`),
            githubJson(`${apiBase}/readme`)
        ]);
        const languageEntries = languageResult.status === "fulfilled" ? Object.entries(languageResult.value) : [];
        const totalLanguageBytes = languageEntries.reduce((sum, [, bytes]) => sum + bytes, 0) || 1;
        const languages = languageEntries
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
            .map(([language, bytes]) => ({ name: language, percent: Math.round((bytes / totalLanguageBytes) * 100) }));
        const sponsoredAd = chooseSponsoredAd(
            { name: repository.name, login: repository.owner.login, bio: repository.description, company: "" },
            [...languages.map(language => language.name), ...(repository.topics || [])]
        );
        const contents = contentResult.status === "fulfilled" && Array.isArray(contentResult.value)
            ? contentResult.value.slice(0, 8).map(item => ({ name: item.name, type: item.type, html_url: item.html_url }))
            : [];
        let readme = "";
        if (readmeResult.status === "fulfilled" && readmeResult.value.content) {
            readme = summarizeReadme(Buffer.from(readmeResult.value.content, "base64").toString("utf8"));
        }

        const title = `${repository.name.slice(0, 56)} | GitHub Source ZIP Download | OLIO`;
        const summary = (repository.description || `Explore ${repository.name}, an open source GitHub project by ${repository.owner.login}.`)
            .replace(/\s+/g, " ").replace(/[.!?]\s*$/, "").slice(0, 112);
        const description = `${summary}. Download the source ZIP on OLIO.`;
        const branchPath = (repository.default_branch || "main").split("/").map(encodeURIComponent).join("/");
        const downloadUrl = `${repository.html_url}/archive/refs/heads/${branchPath}.zip`;
        const seo = makeSeo(req, pathname, {}, title, description, 1, 1, repository.name);
        seo.image = repository.owner.avatar_url;
        seo.schema = {
            "@context": "https://schema.org",
            "@type": "SoftwareSourceCode",
            name: repository.name,
            description,
            codeRepository: repository.html_url,
            associatedMedia: {
                "@type": "DataDownload",
                name: `${repository.name} source ZIP`,
                contentUrl: downloadUrl,
                encodingFormat: "application/zip"
            },
            url: seo.canonical,
            programmingLanguage: languages.map(language => language.name),
            author: { "@type": "Person", name: repository.owner.login, url: repository.owner.html_url },
            license: repository.license?.spdx_id || undefined,
            dateModified: repository.pushed_at || repository.updated_at,
            keywords: repository.topics || []
        };
        const resolvedSeo = applySeoOverride(seo, "repositories", `${repository.owner.login}/${repository.name}`);
        return res.render("repo-detail", { notFound: false, repository, languages, contents, readme, downloadUrl, sponsoredAd, error: "", seo: resolvedSeo });
    } catch (error) {
        const notFound = /not found/i.test(error.message);
        const seo = makeSeo(req, pathname, {}, fallbackTitle, fallbackDescription, 1, 1, "GitHub repository");
        seo.schema = { "@context": "https://schema.org", "@type": "WebPage", name: fallbackTitle, description: fallbackDescription, url: seo.canonical };
        return res.status(notFound ? 404 : 503).render("repo-detail", {
            notFound: true,
            repository: null,
            languages: [],
            contents: [],
            readme: "",
            error: notFound ? "This GitHub repository could not be found." : githubErrorMessage(error),
            seo
        });
    }
});

app.get("/talent", async (req, res) => {
    const query = textParam(req.query.q);
    const page = boundedPage(req.query.page);
    const params = { q: query, language: "" };
    const title = `${query ? `GitHub developers for ${query}` : "Explore GitHub developers and talent"} | OLIO`;
    const description = query
        ? `Discover GitHub developer profiles matching ${query}. Explore their public projects and connect with the people building technology.`
        : "Discover GitHub developers, explore public profiles, and connect with the people building technology around the world.";
    const terms = [query, "type:user"].filter(Boolean).join(" ");
    const searchUrl = `https://api.github.com/search/users?q=${encodeURIComponent(terms)}&sort=followers&order=desc&per_page=9&page=${page}`;

    try {
        const data = await githubJson(searchUrl);
        const profiles = await Promise.all((data.items || []).map(async result => {
            try {
                return await githubJson(`https://api.github.com/users/${encodeURIComponent(result.login)}`);
            } catch {
                return result;
            }
        }));
        const pageCount = Math.max(1, Math.min(100, Math.ceil((data.total_count || 0) / 9)));
        res.render("talent", {
            query,
            page,
            users: profiles,
            resultCount: data.total_count || 0,
            pageCount,
            error: "",
            pageUrl: nextPage => makePageUrl("/talent", params, nextPage),
            seo: makeSeo(req, "/talent", params, title, description, page, pageCount, "GitHub Developer Profiles")
        });
    } catch (error) {
        res.status(503).render("talent", {
            query,
            page,
            users: [],
            resultCount: 0,
            pageCount: 1,
            error: githubErrorMessage(error),
            pageUrl: nextPage => makePageUrl("/talent", params, nextPage),
            seo: makeSeo(req, "/talent", params, title, description, page, 1, "GitHub Developer Profiles")
        });
    }
});

app.get("/talent/:username", async (req, res) => {
    const username = textParam(req.params.username, 39);
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(username)) {
        const base = (process.env.SITE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
        return res.status(404).render("talent-profile", {
            notFound: true,
            username,
            user: null,
            repositories: [],
            technologies: [],
            error: "This GitHub username is not valid.",
            seo: {
                title: "Developer profile not found | OLIO",
                description: "Open a developer profile from OLIO's GitHub talent directory.",
                canonical: `${base}/talent/${encodeURIComponent(username)}`,
                image: `${base}/logo.png`,
                schema: { "@context": "https://schema.org", "@type": "WebPage", name: "OLIO developer profile" }
            }
        });
    }

    try {
        const user = await githubJson(`https://api.github.com/users/${encodeURIComponent(username)}`);
        const repositories = await githubJson(`https://api.github.com/users/${encodeURIComponent(username)}/repos?sort=updated&direction=desc&per_page=6&type=owner`);
        const technologyCounts = new Map();
        repositories.forEach(repository => {
            if (repository.language) technologyCounts.set(repository.language, (technologyCounts.get(repository.language) || 0) + 1);
        });
        const technologies = [...technologyCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 6)
            .map(([name]) => name);
        const sponsoredAd = chooseSponsoredAd(user, technologies);
        const base = (process.env.SITE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
        const canonical = `${base}/talent/${encodeURIComponent(user.login)}`;
        const displayName = user.name || user.login;
        const description = user.bio
            ? `${displayName} on OLIO: ${user.bio}`
            : `Explore ${displayName}'s developer profile, selected GitHub projects, and technologies on OLIO.`;
        const seo = {
            title: `${displayName} (@${user.login}) | Developer Profile | OLIO`,
            description: description.slice(0, 155),
            canonical,
            image: user.avatar_url,
            prev: null,
            next: null,
            schema: {
                "@context": "https://schema.org",
                "@type": "ProfilePage",
                name: `${displayName} on OLIO`,
                url: canonical,
                description: description.slice(0, 300),
                mainEntity: {
                    "@type": "Person",
                    name: displayName,
                    alternateName: user.login,
                    image: user.avatar_url,
                    url: canonical,
                    sameAs: [user.html_url],
                    description: user.bio || undefined,
                    worksFor: user.company ? { "@type": "Organization", name: user.company } : undefined,
                    address: user.location ? { "@type": "PostalAddress", addressLocality: user.location } : undefined
                }
            }
        };
        const resolvedSeo = applySeoOverride(seo, "talentProfiles", user.login);
        return res.render("talent-profile", { notFound: false, username: user.login, user, repositories, technologies, sponsoredAd, seo: resolvedSeo });
    } catch (error) {
        const notFound = /Not Found/i.test(error.message);
        const canonical = `${(process.env.SITE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "")}/talent/${encodeURIComponent(username)}`;
        const seo = {
            title: notFound ? "Developer profile not found | OLIO" : `Developer profile unavailable | OLIO`,
            description: "Open a developer profile from OLIO's GitHub talent directory.",
            canonical,
            image: `${(process.env.SITE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "")}/logo.png`,
            prev: null,
            next: null,
            schema: { "@context": "https://schema.org", "@type": "WebPage", name: "OLIO developer profile" }
        };
        return res.status(notFound ? 404 : 503).render("talent-profile", { notFound, username, user: null, repositories: [], technologies: [], seo, error: notFound ? "This GitHub profile could not be found." : githubErrorMessage(error) });
    }
});

app.get("/robots.txt", (req, res) => {
    const base = (process.env.SITE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
    res.type("text/plain").send(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${base}/sitemap.xml\n`);
});

app.get("/sitemap.xml", (req, res) => {
    if (sitemapCache.body && sitemapCache.expires > Date.now()) return res.type("application/xml").send(sitemapCache.body);

    const base = (process.env.SITE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
    const entries = new Map();
    const escapeXml = value => String(value).replace(/[<>&"']/g, character => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "\"": "&quot;", "'": "&apos;" })[character]);
    const addEntry = (pathname, lastmod = "") => {
        const loc = new URL(pathname, `${base}/`).toString();
        entries.set(loc, `<url><loc>${escapeXml(loc)}</loc>${lastmod ? `<lastmod>${escapeXml(lastmod)}</lastmod>` : ""}</url>`);
    };
    const staticPaths = ["/", "/about", "/repos", "/repos?sort=updated", "/talent", "/promote", ...[...repoLanguages].map(language => makePageUrl("/repos", { q: "", language }, 1))];
    staticPaths.forEach(pathname => addEntry(pathname));

    Promise.allSettled([
        githubJson(`https://api.github.com/search/repositories?q=${encodeURIComponent("is:public stars:>100")}&sort=stars&order=desc&per_page=100&page=1`),
        githubJson(`https://api.github.com/search/repositories?q=${encodeURIComponent("is:public")}&sort=updated&order=desc&per_page=100&page=1`),
        githubJson(`https://api.github.com/search/users?q=${encodeURIComponent("type:user")}&sort=followers&order=desc&per_page=100&page=1`)
    ]).then(results => {
        for (const result of results.slice(0, 2)) {
            if (result.status !== "fulfilled" || !Array.isArray(result.value.items)) continue;
            for (const repository of result.value.items) {
                if (!repository.owner?.login || !repository.name) continue;
                const pathName = `/repos/${encodeURIComponent(repository.owner.login)}/${encodeURIComponent(repository.name)}`;
                addEntry(pathName, repository.pushed_at || repository.updated_at || "");
            }
        }
        const profiles = results[2];
        if (profiles.status === "fulfilled" && Array.isArray(profiles.value.items)) {
            for (const user of profiles.value.items) {
                if (user.type && user.type !== "User") continue;
                if (user.login) addEntry(`/talent/${encodeURIComponent(user.login)}`, user.updated_at || "");
            }
        }

        const body = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[...entries.values()].join("")}</urlset>`;
        sitemapCache = { body, expires: Date.now() + 30 * 60 * 1000 };
        res.type("application/xml").send(body);
    }).catch(error => {
        console.error("Could not build the dynamic sitemap:", error.message);
        const body = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[...entries.values()].join("")}</urlset>`;
        sitemapCache = { body, expires: Date.now() + 5 * 60 * 1000 };
        res.type("application/xml").send(body);
    });
});

app.use((req, res) => res.status(404).send("Page not found"));

app.listen(port, () => {
    console.log(`OLIO is running at http://localhost:${port}`);
    console.log(`GitHub API token: ${process.env.GITHUB_TOKEN ? `configured from ${githubTokenSource}` : "not configured"}`);
});
