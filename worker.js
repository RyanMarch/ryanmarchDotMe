import { myProjects } from './public/assets/js/project-data.js';
import { buildImageSrcset } from './public/assets/js/image-utils.js';
import { pickNextProject } from './public/assets/js/related-projects.js';
import redirects from './config/redirects.json';
import { handleAdminApi, isAdminRequest, sameOrigin } from './admin-api.js';
import { adminEmail, withEditor } from './admin-http.js';
import { recordNotFound } from './not-found.js';
import { recordEvent, runDueSchedules } from './admin-extra.js';
import { ContactInbox, handlePublicContact, pruneContactInbox } from './contact-inbox.js';

export { ContactInbox };

/**
 * Cloudflare Worker for Ryan March | Product & Technology
 * Intercepts requests to /project/* and injects dynamic SEO/OG tags,
 * manages URL redirects, and serves a proper 404 page.
 */

const R2_MEDIA_RE = /(src|href)="(?:\.\/)?content\/[^/]+\/(?:audio|downloads|files)?\/?([^"]+\.(?:mp3|m4a|zip|aup3))"/g;
function rewriteMediaUrls(html) {
    return html.replace(R2_MEDIA_RE, '$1="https://media.ryanmarch.me/$2"');
}

// Some crawlers ignore <base href="/"> and would read "content/..." on a /project/<id>/ page as
// /project/<id>/content/..., so anything sent in the HTML is rooted at "/".
function rootContentList(value) {
    return value.replace(/(^|,\s*)(?:\.\/)?content\//g, '$1/content/');
}

function rootContentPaths(html) {
    return html.replace(/\b(src|href|poster|srcset)="([^"]*)"/g, (_, attr, value) => `${attr}="${rootContentList(value)}"`);
}

// Pages that exist only to be framed inside a write-up, mapped to that write-up's project.
const EMBED_PAGES = { '/content/rentpress-data-hub/data-hub-diagram': 'rentpress-data-hub' };

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function buildSsrFooter(project, projects) {
    const next = pickNextProject(projects, project.id, new Set([project.id]));
    let moreHtml = '';
    if (next) {
        const responsive = buildImageSrcset(next);
        const srcset = responsive ? ` srcset="${responsive.srcset}" sizes="120px"` : '';
        const thumb = next.image ? `<img src="/${escapeHtml(next.image.replace(/^\/+/, ''))}"${srcset} alt="" loading="lazy">` : '';
        moreHtml = `<a href="/project/${escapeHtml(next.id)}/" class="next-project" data-project-id="${escapeHtml(next.id)}">
        ${thumb}
        <span class="next-project-text">
            <span class="next-project-label">Keep exploring</span>
            <strong>${escapeHtml(next.title)}</strong>
            <span>${escapeHtml(next.subtitle || '')}</span>
        </span>
    </a>`;
    }

    const parts = [];
    if (project.sourceUrl) {
        parts.push(`<a href="${escapeHtml(project.sourceUrl)}" class="project-btn project-detail-btn btn-secondary" target="_blank" rel="noopener noreferrer"><span>View More</span></a>`);
    }
    if (project.actionUrl) {
        parts.push(`<a href="${escapeHtml(project.actionUrl)}" class="project-btn project-detail-btn" target="_blank" rel="noopener noreferrer"><span>${escapeHtml(project.actionText || 'Visit')}</span></a>`);
    }
    parts.push(`<a href="/contact/?topic=project&project=${encodeURIComponent(project.title)}" class="project-detail-contact-link" data-contact-open data-contact-topic="project" data-contact-project="${escapeHtml(project.title)}">Ask about this project</a>`);
    if (moreHtml) parts.push(moreHtml);
    parts.push('<a href="/" class="project-detail-back-btn data-spa-link">Back to Home</a>');

    const divider = (project.actionUrl || project.sourceUrl) ? '<hr class="project-detail-footer-divider" data-ssr-footer>\n' : '';
    return `${divider}<div class="project-detail-footer-actions" id="project-detail-footer-actions" data-ssr-footer>\n    ${parts.join('\n    ')}\n</div>`;
}

function buildSsrHomeGrid(projects, archived) {
    const list = projects.filter(p => {
        if (p.unpublished) return false;
        const isArchived = (p.tags || []).some(t => (t.label || '').toLowerCase() === 'archive');
        return isArchived === archived;
    });
    if (list.length === 0) return '';
    const items = list.map(p => {
        const href = p.hasExtendedContent
            ? `/project/${escapeHtml(p.id)}/`
            : (p.actionUrl ? escapeHtml(p.actionUrl) : '');
        const titleHtml = href
            ? `<a href="${href}">${escapeHtml(p.title)}</a>`
            : escapeHtml(p.title);
        const subHtml = p.subtitle ? `<p>${escapeHtml(p.subtitle)}</p>` : '';
        return `<article><h2>${titleHtml}</h2>${subHtml}</article>`;
    }).join('\n    ');
    return `<div class="ssr-project-list" data-ssr-projects>\n    ${items}\n</div>`;
}

class MetaRewriter {
    constructor(project) {
        this.project = project;
        this.fullTitle = this.project.seoTitle ? `${this.project.seoTitle} | Ryan March` : `${this.project.title} | Ryan March`;
        this.canonicalUrl = `https://ryanmarch.me/project/${this.project.id}/`;
    }

    element(element) {
        const tagName = element.tagName;

        if (tagName === 'title') {
            element.setInnerContent(this.fullTitle);
        } else if (tagName === 'meta') {
            const property = element.getAttribute('property');
            const name = element.getAttribute('name');

            if (property === 'og:title') {
                element.setAttribute('content', this.fullTitle);
            } else if (property === 'og:description') {
                element.setAttribute('content', this.project.seoDescription || this.project.subtitle);
            } else if (property === 'og:image') {
                // Social crawlers don't reliably render AVIF, so prefer a dedicated ogImage (JPEG/PNG, 1200x630).
                const shareImage = this.project.ogImage || this.project.image;
                if (shareImage) {
                    const imageUrl = shareImage.startsWith('http')
                        ? shareImage
                        : `https://ryanmarch.me/${shareImage.replace(/^\/+/, '')}`;
                    element.setAttribute('content', imageUrl);
                }
            } else if (name === 'description') {
                element.setAttribute('content', this.project.seoDescription || this.project.subtitle);
            }
        } else if (tagName === 'link') {
            const rel = element.getAttribute('rel');
            if (rel === 'canonical') {
                element.setAttribute('href', this.canonicalUrl);
            }
        }
    }
}

class SchemaRewriter {
    constructor(project) {
        this.project = project;
    }

    element(element) {
        const tags = this.project.tags || [];
        const isSoftware = tags.some(t => {
            const label = (t.label || '').toLowerCase();
            return ['app', 'design tool', 'platform', 'backend', 'experimentation'].includes(label);
        });

        const hasGithubRepo = isSoftware && Boolean(this.project.sourceUrl && /github\.com/i.test(this.project.sourceUrl));
        const schema = {
            "@context": "https://schema.org",
            "@type": hasGithubRepo ? ["SoftwareApplication", "SoftwareSourceCode"] : (isSoftware ? "SoftwareApplication" : "CreativeWork"),
            "name": this.project.title,
            "description": this.project.seoDescription || this.project.subtitle,
            "url": `https://ryanmarch.me/project/${this.project.id}/`,
            "mainEntityOfPage": {
                "@type": "WebPage",
                "@id": `https://ryanmarch.me/project/${this.project.id}/`
            },
            "creator": {
                "@type": "Person",
                "name": "Ryan March",
                "url": "https://ryanmarch.me"
            }
        };

        const sameAs = [...new Set([this.project.actionUrl, this.project.sourceUrl].filter(u => u && /^https?:\/\//i.test(u)))];
        if (sameAs.length > 0) {
            schema.sameAs = sameAs;
        }
        if (hasGithubRepo) {
            schema.codeRepository = this.project.sourceUrl;
        }

        if (tags.length > 0) {
            schema.keywords = tags.map(t => t.label).join(', ');
        }

        const schemaImage = this.project.ogImage || this.project.image;
        if (schemaImage) {
            schema.image = schemaImage.startsWith('http')
                ? schemaImage
                : `https://ryanmarch.me/${schemaImage.replace(/^\/+/, '')}`;
        }

        if (isSoftware) {
            let category = "DeveloperApplication";
            const tagLabels = tags.map(t => t.label.toLowerCase());
            if (tagLabels.includes("design tool")) {
                category = "DesignApplication";
            } else if (tagLabels.includes("app") && this.project.id.includes("weather")) {
                category = "WeatherApplication";
            } else if (tagLabels.includes("platform") || tagLabels.includes("backend")) {
                category = "BusinessApplication";
            }
            schema.applicationCategory = category;
            schema.operatingSystem = "Any";

            schema.offers = {
                "@type": "Offer",
                "price": "0",
                "priceCurrency": "USD"
            };
        }

        element.setAttribute('id', isSoftware ? 'schema-software' : 'schema-work');
        element.setInnerContent(JSON.stringify(schema, null, 2));
    }
}

class PreloadRewriter {
    constructor(project) {
        this.project = project;
    }

    element(element) {
        if (!this.project.image) {
            // Remove the preload link if there is no hero image
            element.remove();
            return;
        }

        // Resolve absolute path (with leading slash)
        const imagePath = this.project.image.startsWith('/')
            ? this.project.image
            : `/${this.project.image}`;

        element.setAttribute('href', imagePath);

        // Data-driven variants (imageWidths in project-data.js) take priority over the legacy list below.
        const responsive = buildImageSrcset(this.project);
        if (responsive) {
            element.setAttribute('imagesrcset', rootContentList(responsive.srcset));
            element.setAttribute('imagesizes', responsive.sizes);
            return;
        }

        // Build srcset and sizes in the same way as projects.js
        const dotIndex = imagePath.lastIndexOf(".");
        if (dotIndex !== -1 && (
            this.project.id === "icon-studio" ||
            this.project.id === "motion-poster" ||
            this.project.id === "bowserstack" ||
            this.project.id === "rentpress" ||
            this.project.id === "aasc-analytics"
        )) {
            const base = imagePath.substring(0, dotIndex);
            const ext = imagePath.substring(dotIndex);
            const suffix = this.project.id === "aasc-analytics" ? "-small" : "-sm";
            const smImage = `${base}${suffix}${ext}`;

            let H = this.project.imageWidth;
            let T = Math.round(this.project.imageWidth / 2);

            if (this.project.id === "icon-studio") {
                H = 800;
                T = 400;
            } else if (this.project.id === "motion-poster") {
                H = 1000;
                T = 600;
            } else if (this.project.id === "bowserstack") {
                H = 480;
                T = 300;
            } else if (this.project.id === "rentpress") {
                H = 800;
                T = 485;
            } else if (this.project.id === "aasc-analytics") {
                H = 1920;
                T = 800;
            }

            const srcset = `${smImage} ${T}w, ${imagePath} ${H}w`;
            const sizes = `(max-width: 700px) 90vw, (max-width: 1050px) 45vw, ${this.project.size === "large" ? "500px" : "300px"}`;

            element.setAttribute('imagesrcset', rootContentList(srcset));
            element.setAttribute('imagesizes', sizes);
        } else {
            // Remove srcset and sizes if not a multi-size image
            element.removeAttribute('imagesrcset');
            element.removeAttribute('imagesizes');
        }
    }
}


export default {
    async scheduled(event, env, ctx) {
        ctx.waitUntil(Promise.all([
            runDueSchedules(env),
            pruneContactInbox(env)
        ]));
    },
    async fetch(request, env, ctx) {
        try {
            const url = new URL(request.url);

            // Determine if running locally to bypass recursive routing loopback in wrangler dev
            const isLocal = request.headers.has('mf-original-hostname') || url.hostname.startsWith('localhost') || url.hostname.startsWith('127.0.0.1') || url.hostname === 'assets.local';
            const assetHost = isLocal ? 'http://assets.local' : url.origin;
            const redirectOrigin = isLocal ? url.origin : 'https://ryanmarch.me';

            // Redirect HTTP to HTTPS in production, cleaning www prefix if present
            if (!isLocal && (url.protocol === 'http:' || request.headers.get('x-forwarded-proto') === 'http')) {
                const cleanHostname = url.hostname.replace(/^www\./i, '');
                return Response.redirect(`https://${cleanHostname}${url.pathname}${url.search}`, 301);
            }

            // Redirect www to non-www (HTTPS requests in production)
            if (url.hostname === 'www.ryanmarch.me') {
                return Response.redirect(`https://ryanmarch.me${url.pathname}${url.search}`, 301);
            }

            const path = url.pathname;

            const normalizePath = (p) => {
                const clean = p.trim().replace(/\/+$/, '');
                return clean === '' ? '/' : clean;
            };

            const cleanPath = normalizePath(path);

            // Anonymous counters for plays and outbound clicks on project pages (see events.js).
            if (cleanPath === '/api/e') return recordEvent(request, env, myProjects);

            // The admin is a single-page app under /admin (/admin/media, /admin/media/ledger, ...).
            // The old /admin.html form redirects to it, and so does a trailing slash.
            const isAdminPath = cleanPath === '/admin' || cleanPath.startsWith('/admin/');
            if (cleanPath === '/admin.html' || (isAdminPath && path !== cleanPath)) {
                return new Response(null, {
                    status: 301,
                    headers: {
                        'Location': `${redirectOrigin}${cleanPath === '/admin.html' ? '/admin' : cleanPath}${url.search}`,
                        'X-Robots-Tag': 'noindex, nofollow'
                    }
                });
            }

            // Analytics + dashboard endpoints (see admin-api.js)
            const adminApiResponse = await handleAdminApi(request, env, url, cleanPath, {
                projects: myProjects,
                redirects,
                assetFetch: (p, method = 'GET') => env.ASSETS.fetch(new Request(`${assetHost}${p}`, { method }))
            });
            if (adminApiResponse) return adminApiResponse;

            // Handle API proxy for the admin editor (GitHub contents API)
            if (cleanPath === '/api/admin/file') {
                // Check authorization: CF Access (production) or Bearer password (local dev fallback)
                if (!(await isAdminRequest(request, env))) {
                    return new Response('Unauthorized', { status: 401 });
                }
                if (request.method !== 'GET' && !sameOrigin(request, url)) {
                    return new Response('Forbidden', { status: 403 });
                }

                let filePath = url.searchParams.get('path');
                let branch = url.searchParams.get('branch') || 'main';
                if (request.method === 'POST') {
                    try {
                        const body = await request.clone().json();
                        if (body && body.path) {
                            filePath = body.path;
                        }
                        if (body && body.branch) {
                            branch = body.branch;
                        }
                    } catch {
                        // Ignore body parsing failures
                    }
                }

                if (!filePath) {
                    return new Response('Missing path parameter', { status: 400 });
                }

                // Restrict files to content/ and specific global files to prevent arbitrary reads/writes
                const isAllowedPath =
                    filePath.startsWith('content/') ||
                    filePath === 'index.html' ||
                    filePath === 'assets/js/project-data.js' ||
                    filePath === 'sitemap.xml' ||
                    filePath === 'redirects.json' ||
                    filePath === 'robots.txt';

                if (!isAllowedPath) {
                    return new Response('Forbidden path', { status: 403 });
                }

                // Admin paths are site-relative; in the repo they live under public/ (redirects in config/)
                const repoPath = filePath === 'redirects.json' ? 'config/redirects.json' : `public/${filePath}`;

                const githubRepo = env.GITHUB_REPO;
                const githubUserAgent = `${githubRepo.split('/').pop()}-Cloudflare-Worker`;

                if (request.method === 'GET') {
                    // Fetch file from GitHub with ref branch parameter
                    const githubApiUrl = `https://api.github.com/repos/${githubRepo}/contents/${repoPath}?ref=${branch}`;
                    const ghRes = await fetch(githubApiUrl, {
                        headers: {
                            'Authorization': `token ${env.GITHUB_PAT}`,
                            'User-Agent': githubUserAgent
                        }
                    });
                    if (!ghRes.ok) {
                        return new Response(await ghRes.text(), { status: ghRes.status });
                    }
                    const data = await ghRes.json();
                    return new Response(JSON.stringify({
                        content: data.content,
                        sha: data.sha
                    }), {
                        status: 200,
                        headers: {
                            'Content-Type': 'application/json',
                            'Cache-Control': 'no-store, no-cache, must-revalidate'
                        }
                    });
                } else if (request.method === 'POST') {
                    // Commit file to GitHub
                    const body = await request.json();
                    const githubApiUrl = `https://api.github.com/repos/${githubRepo}/contents/${repoPath}`;
                    const ghRes = await fetch(githubApiUrl, {
                        method: 'PUT',
                        headers: {
                            'Authorization': `token ${env.GITHUB_PAT}`,
                            'User-Agent': githubUserAgent,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify({
                            message: withEditor(body.message || `admin: update ${filePath}`, adminEmail(request)),
                            content: body.content, // base64 encoded content
                            sha: body.sha, // required if updating existing file
                            branch: branch
                        })
                    });
                    if (!ghRes.ok) {
                        return new Response(await ghRes.text(), { status: ghRes.status });
                    }
                    const data = await ghRes.json();
                    return new Response(JSON.stringify({
                        success: true,
                        sha: data.content.sha,
                        commit: data.commit?.sha || null
                    }), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' }
                    });
                } else {
                    return new Response('Method Not Allowed', { status: 405 });
                }
            }

            // 0. Public contact form API
            if (cleanPath === '/api/contact') {
                return await handlePublicContact(request, env);
            }

            // 1. Check legacy portfolio paths first
            if (cleanPath === '/portfolio' || cleanPath.startsWith('/portfolio/')) {
                const segments = cleanPath.split('/');
                const projectSlug = segments[2];

                if (projectSlug) {
                    const searchSuffix = url.search ? url.search : '';
                    return Response.redirect(`${redirectOrigin}/project/${projectSlug.toLowerCase()}/${searchSuffix}`, 301);
                } else {
                    return Response.redirect(`${redirectOrigin}/${url.search}`, 301);
                }
            }

            // 1.1. A crawler that resolved a relative media path against the project page (see rootContentPaths)
            const nestedContent = cleanPath.match(/^\/project\/[^/]+(\/content\/.+)$/i);
            if (nestedContent) {
                return Response.redirect(`${redirectOrigin}${nestedContent[1]}${url.search}`, 301);
            }

            // 1.2. Check standard redirects next
            const redirectMatch = redirects.find(r => normalizePath(r.source).toLowerCase() === cleanPath.toLowerCase());
            if (redirectMatch) {
                const targetUrl = new URL(redirectMatch.destination, redirectOrigin);
                for (const [key, value] of url.searchParams) {
                    targetUrl.searchParams.set(key, value);
                }
                return Response.redirect(targetUrl.toString(), redirectMatch.permanent ? 301 : 302);
            }

            // 1.5. Embed-only pages: visiting one goes to its write-up; framed (or crawled) it is served but not indexed alone.
            const embedPath = cleanPath.toLowerCase().replace(/\.html$/, '');
            if (Object.hasOwn(EMBED_PAGES, embedPath)) {
                if (request.headers.get('sec-fetch-dest') === 'document') {
                    return new Response(null, { status: 302, headers: { 'Location': `${redirectOrigin}/project/${EMBED_PAGES[embedPath]}/`, 'Cache-Control': 'no-store' } });
                }
                // Ask for the extensionless asset so ".html" is answered directly instead of with another redirect
                const asset = await env.ASSETS.fetch(new Request(`${assetHost}${embedPath}${url.search}`, request));
                const headers = new Headers(asset.headers);
                headers.set('X-Robots-Tag', 'noindex, indexifembedded');
                headers.append('Vary', 'Sec-Fetch-Dest');
                return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
            }

            // 1.7. Normalize trailing slash for project details
            const projectNormalizeMatch = cleanPath.match(/^\/project\/([^/]+)$/i);
            if (projectNormalizeMatch) {
                const projectId = projectNormalizeMatch[1];
                const project = myProjects.find(p => !p.unpublished && p.id.toLowerCase() === projectId.toLowerCase());
                // If they visited a valid project path, force redirect to a clean trailing-slash format
                if (project && !path.endsWith('/')) {
                    return Response.redirect(`${redirectOrigin}/project/${project.id}/${url.search}`, 301);
                }
            }

            // 1b. Internal rewrites for root-level favicon/manifest files
            if (cleanPath === '/favicon.ico') {
                return env.ASSETS.fetch(new Request(`${assetHost}/assets/favicon/favicon.ico`, request));
            }
            if (cleanPath === '/apple-touch-icon.png') {
                return env.ASSETS.fetch(new Request(`${assetHost}/assets/favicon/apple-touch-icon.png`, request));
            }
            if (cleanPath === '/site.webmanifest') {
                return env.ASSETS.fetch(new Request(`${assetHost}/assets/favicon/site.webmanifest`, request));
            }

            // 2. Validate route to determine if it should 404
            const isStaticAsset =
                cleanPath.startsWith('/assets/') ||
                cleanPath.startsWith('/content/') ||
                [
                    '/robots.txt',
                    '/sitemap.xml',
                    '/favicon.ico',
                    '/404.html',
                    '/404',
                    '/index.html'
                ].includes(cleanPath.toLowerCase()) || isAdminPath;

            const projectMatch = cleanPath.match(/^\/project\/([^/]+)$/i);
            let isValidProject = false;
            let project = null;
            if (projectMatch) {
                const projectId = projectMatch[1];
                project = myProjects.find(p => !p.unpublished && p.id.toLowerCase() === projectId.toLowerCase());
                if (project) {
                    isValidProject = true;
                }
            }

            // An unpublished project's write-up text must not be fetchable either (its images stay reachable).
            const writeupOwner = cleanPath.match(/^\/content\/([^/]+)(?:\/index(?:\.html)?)?$/i)?.[1]?.toLowerCase();
            const isHiddenWriteup = Boolean(writeupOwner) && myProjects.some(p => p.unpublished && p.id.toLowerCase() === writeupOwner);

            const isContactPath = cleanPath.toLowerCase() === '/contact';
            const isValidRoute = !isHiddenWriteup && (cleanPath === '/' || isContactPath || isStaticAsset || isValidProject);

            if (!isValidRoute) {
                recordNotFound(env, ctx, request);
                // Fetch and return the custom 404 page directly from static assets (using extensionless '/404' to match Workers Assets clean URLs)
                const response404 = await env.ASSETS.fetch(new Request(`${assetHost}/404`, request));
                // The body is already decoded, so don't forward its encoding/length headers (they break the response).
                const headers404 = new Headers(response404.headers);
                headers404.delete('content-encoding');
                headers404.delete('content-length');
                headers404.set('Content-Type', 'text/html; charset=utf-8');
                return new Response(response404.body, { status: 404, headers: headers404 });
            }

            // Fetch the asset — for valid project routes, explicitly serve index.html
            // (we can't rely on SPA fallback since we removed not_found_handling)
            const assetUrl = new URL(url.pathname + url.search, assetHost);
            const assetRequest = (isValidProject || isContactPath)
                ? new Request(`${assetHost}/`, request)
                : new Request(assetUrl.toString(), request);
            const shouldFetchWriteup = isValidProject && project?.hasExtendedContent && request.method !== 'HEAD';
            const [response, writeupRes] = await Promise.all([
                env.ASSETS.fetch(assetRequest),
                shouldFetchWriteup ? env.ASSETS.fetch(new Request(`${assetHost}/content/${project.id}/`)) : Promise.resolve(null)
            ]);

            // A missing image or script must be a real 404. Workers Assets falls back to index.html (a 200) for unknown paths,
            // which would look like a page that exists. Only asset-like paths are affected; pages and .html files are not.
            if (isStaticAsset && /\.[a-z0-9]{2,5}$/i.test(cleanPath) && !/\.html?$/i.test(cleanPath)
                && (response.headers.get('content-type') || '').includes('text/html')) {
                return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
            }

            // If it's a valid project route and the response is HTML, rewrite the meta tags and drop homepage blocks
            if (isValidProject && project && response.headers.get('content-type')?.includes('text/html')) {
                let ssrWriteup = null;
                if (writeupRes && writeupRes.ok && writeupRes.headers.get('content-type')?.includes('text/html')) {
                    const raw = await writeupRes.text();
                    // Guard against SPA fallback returning index.html for a missing fragment
                    if (raw.trim() && !/^\s*<!doctype\b|<html\b/i.test(raw)) {
                        ssrWriteup = rootContentPaths(rewriteMediaUrls(raw) + '\n' + buildSsrFooter(project, myProjects));
                    }
                }

                const rewriter = new HTMLRewriter()
                    .on('title', new MetaRewriter(project))
                    .on('meta[property="og:title"]', new MetaRewriter(project))
                    .on('meta[property="og:description"]', new MetaRewriter(project))
                    .on('meta[property="og:image"]', new MetaRewriter(project))
                    .on('meta[name="description"]', new MetaRewriter(project))
                    .on('link[rel="canonical"]', new MetaRewriter(project))
                    .on('script#schema-data', new SchemaRewriter(project))
                    .on('link#lcp-preload', new PreloadRewriter(project));

                // Keep the homepage out of what Google reads (duplicate content) but in the document:
                // projects.js unparks these, so going home needs no reload and players keep playing.
                const parkHome = {
                    element(el) {
                        el.before('<template data-home>', { html: true });
                        el.after('</template>', { html: true });
                    }
                };
                for (const selector of ['.top-row', '.filter-container', '#projects-grid', '#archive-divider', '#archive-projects-grid']) {
                    rewriter.on(selector, parkHome);
                }

                if (ssrWriteup) {
                    rewriter
                        .on('body', {
                            element(el) {
                                const existing = el.getAttribute('class');
                                if (!existing) {
                                    el.setAttribute('class', 'standalone-page');
                                } else if (!existing.split(/\s+/).includes('standalone-page')) {
                                    el.setAttribute('class', `${existing} standalone-page`);
                                }
                            }
                        })
                        .on('#project-detail-area', {
                            element(el) {
                                el.setAttribute('data-ssr-project', project.id);
                                el.removeAttribute('style');
                                el.setInnerContent(ssrWriteup, { html: true });
                            }
                        });
                }

                return rewriter.transform(response);
            }

            // Rewrite meta tags for direct /contact/ visits while serving the SPA shell
            if (isContactPath && response.headers.get('content-type')?.includes('text/html')) {
                const contactProject = {
                    id: 'contact',
                    title: 'Contact',
                    seoTitle: 'Contact',
                    seoDescription: 'Get in touch with Ryan March about product work, projects, or feedback.',
                    subtitle: 'Get in touch with Ryan March.'
                };
                const rewriter = new HTMLRewriter()
                    .on('title', { element(el) { el.setInnerContent('Contact | Ryan March'); } })
                    .on('meta[property="og:title"]', { element(el) { el.setAttribute('content', 'Contact | Ryan March'); } })
                    .on('meta[property="og:description"]', { element(el) { el.setAttribute('content', contactProject.seoDescription); } })
                    .on('meta[name="description"]', { element(el) { el.setAttribute('content', contactProject.seoDescription); } })
                    .on('link[rel="canonical"]', { element(el) { el.setAttribute('href', 'https://ryanmarch.me/contact/'); } });
                return rewriter.transform(response);
            }

            // Server-render crawlable homepage project links (removed immediately on client hydration)
            if (cleanPath === '/' && response.headers.get('content-type')?.includes('text/html')) {
                const activeHtml = buildSsrHomeGrid(myProjects, false);
                const archiveHtml = buildSsrHomeGrid(myProjects, true);
                const rewriter = new HTMLRewriter()
                    .on('#projects-grid', {
                        element(el) {
                            if (activeHtml) el.setInnerContent(activeHtml, { html: true });
                        }
                    })
                    .on('#archive-projects-grid', {
                        element(el) {
                            if (archiveHtml) el.setInnerContent(archiveHtml, { html: true });
                        }
                    });
                return rewriter.transform(response);
            }

            if (isAdminPath) {
                // Every /admin/... path gets the admin shell (Workers Assets maps /admin to admin.html); the page routes itself.
                // We use the hostname inside assetHost to prevent recursion loops
                const rewrittenRequest = new Request(`${assetHost}/admin`, request);
                const assetResponse = await env.ASSETS.fetch(rewrittenRequest);
                const newHeaders = new Headers(assetResponse.headers);
                newHeaders.set('X-Robots-Tag', 'noindex, nofollow');
                newHeaders.set('Cache-Control', 'no-store');
                return new Response(assetResponse.body, {
                    status: assetResponse.status,
                    statusText: assetResponse.statusText,
                    headers: newHeaders
                });
            }

            return response;
        } catch (err) {
            console.error('Worker Error:', err.message, err.stack);
            return new Response('Internal Server Error', {
                status: 500,
                headers: { 'Content-Type': 'text/plain' }
            });
        }
    }
};
