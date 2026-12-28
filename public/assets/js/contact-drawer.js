/**
 * Slide-over Contact Drawer controller.
 * - Opens on any click of `<a href="/contact/">` (or `[data-contact-open]`).
 * - Updates URL to `/contact/` via History API; closing restores previous URL.
 * - Direct visits to `/contact/` open the drawer automatically on page load.
 * - Supports prefilling topic & project via `data-contact-topic` / `data-contact-project`
 *   or `?topic=...&project=...`.
 * - Optional Cloudflare Turnstile: loads only when `/api/contact` returns a site key.
 */
(function () {
    const drawer = document.getElementById('contact-drawer');
    const backdrop = document.getElementById('contact-drawer-backdrop');
    const closeBtn = document.getElementById('contact-drawer-close');
    const form = document.getElementById('contact-form');
    const statusBox = document.getElementById('contact-form-status');
    const successBox = document.getElementById('contact-form-success');
    const resetBtn = document.getElementById('contact-form-reset');
    const submitBtn = document.getElementById('contact-submit-btn');
    const topicSelect = document.getElementById('contact-topic');
    const projectWrap = document.getElementById('contact-project-wrap');
    const projectInput = document.getElementById('contact-project');
    const projectLabel = document.getElementById('contact-project-label');
    const turnstileSlot = document.getElementById('contact-turnstile');

    if (!drawer || !form) return;

    let isOpen = false;
    let previousUrl = '/';
    let lastFocused = null;
    let turnstileSiteKey = '';
    let turnstileWidgetId = null;
    let configLoaded = false;

    function isContactUrl(pathname) {
        return pathname.replace(/\/+$/, '').toLowerCase() === '/contact';
    }

    function setStatus(message, type = 'error') {
        if (!statusBox) return;
        statusBox.textContent = message || '';
        statusBox.className = `contact-form-status ${message ? `is-${type}` : ''}`;
        statusBox.hidden = !message;
    }

    function setProjectContext(projectName) {
        const clean = String(projectName || '').trim();
        if (projectInput) projectInput.value = clean;
        if (projectLabel) projectLabel.textContent = clean;
        if (projectWrap) projectWrap.hidden = !clean;
    }

    // The site's light/dark override if there is one, otherwise follow the OS.
    function turnstileTheme() {
        return document.documentElement.getAttribute('data-theme') || 'auto';
    }

    // Stays invisible unless Turnstile needs the visitor to click something.
    function renderTurnstile(turnstile) {
        turnstileSlot.hidden = false;
        turnstileSlot.classList.remove('is-interactive');
        turnstileWidgetId = turnstile.render(turnstileSlot, {
            sitekey: turnstileSiteKey,
            theme: turnstileTheme(),
            size: 'flexible',
            appearance: 'interaction-only',
            'before-interactive-callback': () => turnstileSlot.classList.add('is-interactive')
        });
    }

    function loadTurnstileScript() {
        return new Promise((resolve) => {
            if (window.turnstile) return resolve(window.turnstile);
            const existing = document.querySelector('script[data-turnstile-api]');
            if (existing) {
                existing.addEventListener('load', () => resolve(window.turnstile), { once: true });
                return;
            }
            const script = document.createElement('script');
            script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
            script.async = true;
            script.defer = true;
            script.dataset.turnstileApi = 'true';
            script.addEventListener('load', () => resolve(window.turnstile), { once: true });
            script.addEventListener('error', () => resolve(null), { once: true });
            document.head.appendChild(script);
        });
    }

    async function ensureConfig() {
        if (configLoaded) return;
        configLoaded = true;
        try {
            const res = await fetch('/api/contact');
            if (!res.ok) return;
            const data = await res.json();
            if (data.turnstileSiteKey && turnstileSlot) {
                turnstileSiteKey = data.turnstileSiteKey;
                const turnstile = await loadTurnstileScript();
                if (turnstile && turnstileWidgetId === null) {
                    renderTurnstile(turnstile);
                }
            }
        } catch {
            // Leave Turnstile optional if config fetch fails.
        }
    }

    function openDrawer({ topic, project, pushHistory = true } = {}) {
        if (isOpen) {
            if (topic && topicSelect) topicSelect.value = topic;
            if (project !== undefined) setProjectContext(project);
            return;
        }
        lastFocused = document.activeElement;
        if (!isContactUrl(location.pathname)) {
            previousUrl = location.pathname + location.search + location.hash;
        } else {
            previousUrl = '/';
        }

        if (topic && topicSelect) {
            topicSelect.value = topic;
        }
        if (project !== undefined) {
            setProjectContext(project);
        }

        setStatus('');
        if (successBox) successBox.hidden = true;
        form.hidden = false;

        drawer.classList.add('is-open');
        backdrop?.classList.add('is-open');
        drawer.setAttribute('aria-hidden', 'false');
        backdrop?.setAttribute('aria-hidden', 'false');
        document.body.classList.add('contact-drawer-open');
        isOpen = true;

        if (pushHistory && !isContactUrl(location.pathname)) {
            try {
                history.pushState({ ...(history.state || {}), contactDrawer: true }, '', '/contact/');
            } catch { /* ignore */ }
        }

        void ensureConfig();

        setTimeout(() => {
            document.getElementById('contact-name')?.focus({ preventScroll: true });
        }, 60);
    }

    function closeDrawer({ popHistory = false } = {}) {
        if (!isOpen) return;
        drawer.classList.remove('is-open');
        backdrop?.classList.remove('is-open');
        drawer.setAttribute('aria-hidden', 'true');
        backdrop?.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('contact-drawer-open');
        isOpen = false;

        if (!popHistory && isContactUrl(location.pathname)) {
            try {
                history.replaceState({ ...(history.state || {}), contactDrawer: false }, '', previousUrl || '/');
                // After a direct /contact/ visit the tab is still labelled Contact
                if (location.pathname === '/' && document.title.startsWith('Contact |')) {
                    document.title = 'Ryan March | Product Manager & Creative Technologist';
                    document.querySelector('link[rel="canonical"]')?.setAttribute('href', 'https://ryanmarch.me/');
                }
            } catch { /* ignore */ }
        }

        if (lastFocused && typeof lastFocused.focus === 'function') {
            lastFocused.focus({ preventScroll: true });
        }
    }

    // Intercept clicks on any `/contact/` link or `[data-contact-open]` trigger.
    document.addEventListener('click', (e) => {
        const trigger = e.target.closest('a[href], [data-contact-open]');
        if (!trigger) return;
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;

        let isTrigger = trigger.hasAttribute('data-contact-open');
        let topic = trigger.dataset.contactTopic || '';
        let project = trigger.dataset.contactProject;

        if (!isTrigger && trigger.tagName === 'A') {
            try {
                const targetUrl = new URL(trigger.href, location.href);
                if (targetUrl.origin === location.origin && isContactUrl(targetUrl.pathname)) {
                    isTrigger = true;
                    topic = topic || targetUrl.searchParams.get('topic') || '';
                    if (project === undefined && targetUrl.searchParams.has('project')) {
                        project = targetUrl.searchParams.get('project') || '';
                    }
                }
            } catch { /* ignore */ }
        }

        if (!isTrigger) return;
        e.preventDefault();
        openDrawer({ topic: topic || undefined, project, pushHistory: true });
    });

    closeBtn?.addEventListener('click', () => closeDrawer());
    backdrop?.addEventListener('click', () => closeDrawer());
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isOpen) closeDrawer();
    });

    window.addEventListener('popstate', () => {
        if (isContactUrl(location.pathname)) {
            const params = new URLSearchParams(location.search);
            openDrawer({
                topic: params.get('topic') || undefined,
                project: params.get('project') || undefined,
                pushHistory: false
            });
        } else if (isOpen) {
            closeDrawer({ popHistory: true });
        }
    });

    resetBtn?.addEventListener('click', () => {
        form.reset();
        setProjectContext('');
        setStatus('');
        if (successBox) successBox.hidden = true;
        form.hidden = false;
        if (window.turnstile && turnstileWidgetId !== null) {
            try { window.turnstile.reset(turnstileWidgetId); } catch { /* ignore */ }
        }
        document.getElementById('contact-name')?.focus({ preventScroll: true });
    });

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        setStatus('');

        const name = form.elements.name.value.trim();
        const email = form.elements.email.value.trim();
        const topic = form.elements.topic.value;
        const project = form.elements.project.value.trim();
        const message = form.elements.message.value.trim();
        const website = form.elements.website.value;
        const turnstileToken = (window.turnstile && turnstileWidgetId !== null)
            ? window.turnstile.getResponse(turnstileWidgetId)
            : '';

        if (name.length < 2) {
            setStatus('Please enter your name.');
            form.elements.name.focus();
            return;
        }
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
            setStatus('Please enter a valid email address.');
            form.elements.email.focus();
            return;
        }
        if (message.length < 10) {
            setStatus('Please write a short message (at least 10 characters).');
            form.elements.message.focus();
            return;
        }

        // The check runs out of sight, so say why if it has not finished yet.
        if (turnstileWidgetId !== null && !turnstileToken) {
            setStatus('Still running the spam check. Please try again in a moment.');
            return;
        }

        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'Sending...';
        }

        try {
            const res = await fetch('/api/contact', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, email, topic, project, message, website, turnstileToken })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok) {
                setStatus(data.error || 'Something went wrong. Please try again.');
                if (data.field && form.elements[data.field]) {
                    form.elements[data.field].focus();
                }
                if (window.turnstile && turnstileWidgetId !== null) {
                    try { window.turnstile.reset(turnstileWidgetId); } catch { /* ignore */ }
                }
                return;
            }
            form.reset();
            setProjectContext('');
            form.hidden = true;
            if (successBox) successBox.hidden = false;
        } catch {
            setStatus('Network error. Please try again in a moment.');
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = 'Send message';
            }
        }
    });

    // A widget keeps the theme it was drawn with, so redraw it when the site theme changes.
    new MutationObserver(() => {
        if (!window.turnstile || turnstileWidgetId === null) return;
        window.turnstile.remove(turnstileWidgetId);
        renderTurnstile(window.turnstile);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    // Expose programmatic helper if needed.
    window.openContactDrawer = (opts = {}) => openDrawer(opts);

    // Open automatically if visitor landed directly on /contact/.
    if (isContactUrl(location.pathname)) {
        const params = new URLSearchParams(location.search);
        openDrawer({
            topic: params.get('topic') || undefined,
            project: params.get('project') || undefined,
            pushHistory: false
        });
    }
})();
