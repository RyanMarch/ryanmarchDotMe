/**
 * Contact form Durable Object (SQLite) + submission / inbox / email / export helpers.
 *
 * Uses a plain Durable Object class with fetch() rather than importing
 * `cloudflare:workers` so it stays compatible with both Cloudflare Workers
 * and Node-based Vitest tests.
 */
import { jsonResponse } from './admin-http.js';

export const CONTACT_FROM = 'contact@ryanmarch.me';
export const CONTACT_TO = 'hello@ryanmarch.me';
export const DEFAULT_RETENTION_DAYS = 90;
export const DEFAULT_DAILY_CAP = 50;
const DAY_MS = 86_400_000;

export const CONTACT_TOPICS = [
    { id: 'work', label: 'Work / Product' },
    { id: 'project', label: 'Question about a project' },
    { id: 'feedback', label: 'Feedback or bug report' },
    { id: 'other', label: 'Something else' }
];

export const CONTACT_STATUSES = ['new', 'follow_up', 'replied', 'archived'];

const TOPIC_MAP = new Map(CONTACT_TOPICS.map(t => [t.id, t.label]));
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function sanitizeHeader(value, maxLen = 200) {
    // Strip ASCII control characters (including CR/LF) to prevent header injection.
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, maxLen);
}

function sanitizeText(value, maxLen = 5000) {
    return String(value ?? '')
        .replace(/\r\n/g, '\n')
        // eslint-disable-next-line no-control-regex -- matching control characters is the point
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
        .trim()
        .slice(0, maxLen);
}

function toMessage(row) {
    return {
        id: row.id,
        name: row.name,
        email: row.email,
        topic: row.topic,
        topicLabel: TOPIC_MAP.get(row.topic) || row.topic || 'Something else',
        project: row.project || '',
        message: row.message,
        status: row.status || 'new',
        note: row.note || '',
        readAt: row.read_at || null,
        emailStatus: row.email_status || '',
        createdAt: row.created_at
    };
}

/**
 * Validates and normalizes a public contact form submission payload.
 * Returns `{ ok: true, data }` or `{ ok: false, error, field }` or `{ ok: true, spam: true }`.
 */
export function validateContactPayload(body) {
    if (!body || typeof body !== 'object') {
        return { ok: false, error: 'Invalid request body.' };
    }
    // Hidden honeypot field: pretend success to bots without storing or emailing.
    if (String(body.website ?? body.company ?? '').trim() !== '') {
        return { ok: true, spam: true };
    }

    const name = sanitizeHeader(body.name, 120);
    const email = sanitizeHeader(body.email, 200);
    const rawTopic = String(body.topic ?? 'other').trim().toLowerCase();
    const topic = TOPIC_MAP.has(rawTopic) ? rawTopic : 'other';
    const project = sanitizeHeader(body.project, 120);
    const message = sanitizeText(body.message, 4000);

    if (!name || name.length < 2) {
        return { ok: false, field: 'name', error: 'Please enter your name.' };
    }
    if (!email || !EMAIL_RE.test(email)) {
        return { ok: false, field: 'email', error: 'Please enter a valid email address.' };
    }
    if (!message || message.length < 10) {
        return { ok: false, field: 'message', error: 'Please write a short message (at least 10 characters).' };
    }

    return {
        ok: true,
        spam: false,
        data: { name, email, topic, project, message }
    };
}

/** Builds a plain-text MIME email for Cloudflare Email Sending (`send_email`). */
export function buildMimeEmail({ from, to, replyTo, subject, text }) {
    const safeSubject = sanitizeHeader(subject, 160);
    const safeReply = sanitizeHeader(replyTo, 200);
    const lines = [
        `From: "ryanmarch.me" <${from}>`,
        `To: <${to}>`,
        safeReply ? `Reply-To: <${safeReply}>` : null,
        `Subject: ${safeSubject}`,
        `Date: ${new Date().toUTCString()}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: 8bit',
        '',
        String(text ?? '').replace(/\r?\n/g, '\r\n')
    ].filter(line => line !== null);
    return lines.join('\r\n');
}

export function formatContactEmailText(msg) {
    const lines = [
        `New contact message on ryanmarch.me (#${msg.id})`,
        '',
        `From: ${msg.name} <${msg.email}>`,
        `Topic: ${TOPIC_MAP.get(msg.topic) || msg.topic}`,
        msg.project ? `Project: ${msg.project}` : null,
        `Sent: ${new Date(msg.createdAt).toISOString()}`,
        '',
        'Message:',
        msg.message,
        '',
        '---',
        'Reply directly to this email to respond to the sender.',
        `Manage in admin: https://ryanmarch.me/admin/messages`
    ].filter(line => line !== null);
    return lines.join('\n');
}

function escapeVCard(value) {
    return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,')
        .replace(/\r?\n/g, '\\n');
}

export function buildVCard(msg) {
    const parts = String(msg.name || '').trim().split(/\s+/);
    const first = parts[0] || '';
    const last = parts.length > 1 ? parts.slice(1).join(' ') : '';
    const noteParts = [
        `ryanmarch.me contact (${msg.topicLabel || msg.topic})`,
        msg.project ? `Project: ${msg.project}` : '',
        msg.note ? `Notes: ${msg.note}` : '',
        `Date: ${new Date(msg.createdAt).toISOString().slice(0, 10)}`
    ].filter(Boolean);

    return [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `FN:${escapeVCard(msg.name)}`,
        `N:${escapeVCard(last)};${escapeVCard(first)};;;`,
        `EMAIL;TYPE=INTERNET:${escapeVCard(msg.email)}`,
        `NOTE:${escapeVCard(noteParts.join(' | '))}`,
        'END:VCARD'
    ].join('\r\n') + '\r\n';
}

function escapeCsvCell(value) {
    let str = String(value ?? '');
    // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR).
    if (/^[=+\-@\t\r]/.test(str)) {
        str = `'${str}`;
    }
    if (/[",\r\n]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

export function buildCsv(messages) {
    const header = ['id', 'created_at', 'status', 'topic', 'project', 'name', 'email', 'message', 'note', 'email_status'];
    const rows = messages.map(m => [
        m.id,
        new Date(m.createdAt).toISOString(),
        m.status,
        m.topicLabel || m.topic,
        m.project || '',
        m.name,
        m.email,
        m.message,
        m.note || '',
        m.emailStatus || ''
    ].map(escapeCsvCell).join(','));
    return [header.join(','), ...rows].join('\r\n') + '\r\n';
}

async function verifyTurnstile(token, secret, ip, fetchImpl = fetch) {
    if (!secret) return { ok: true, skipped: true };
    if (!token) return { ok: false, error: 'Please complete the spam check.' };
    try {
        const form = new URLSearchParams();
        form.set('secret', secret);
        form.set('response', token);
        if (ip) form.set('remoteip', ip);
        const res = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            body: form
        });
        const data = await res.json();
        return data?.success ? { ok: true } : { ok: false, error: 'Spam check failed. Please try again.' };
    } catch {
        return { ok: false, error: 'Could not verify spam check. Please try again.' };
    }
}

async function sendNotificationEmail(env, msg) {
    if (!env.CONTACT_EMAIL || typeof env.CONTACT_EMAIL.send !== 'function') {
        return 'skipped:no-binding';
    }
    const from = env.CONTACT_FROM || CONTACT_FROM;
    const to = env.CONTACT_TO || CONTACT_TO;
    const subjectBase = msg.project
        ? `[ryanmarch.me] ${msg.project}: ${msg.name}`
        : `[ryanmarch.me] ${TOPIC_MAP.get(msg.topic) || 'Message'} from ${msg.name}`;
    const text = formatContactEmailText(msg);

    try {
        // Support Cloudflare Workers Email Service `send({ from, to, replyTo, subject, text })`
        // as well as raw MIME `EmailMessage` senders (for older bindings or mocks).
        const raw = buildMimeEmail({ from, to, replyTo: msg.email, subject: subjectBase, text });
        await env.CONTACT_EMAIL.send({
            from,
            to,
            replyTo: msg.email,
            subject: subjectBase,
            text,
            raw
        });
        return 'sent';
    } catch (err) {
        const code = err?.code || err?.message || 'unknown';
        return `failed:${String(code).slice(0, 120)}`;
    }
}

/**
 * Private SQLite-backed Durable Object for contact submissions.
 * Exposed via fetch() so it needs no runtime-specific base class import.
 */
export class ContactInbox {
    constructor(ctx, env) {
        this.ctx = ctx;
        this.env = env;
        if (ctx?.blockConcurrencyWhile) {
            void ctx.blockConcurrencyWhile(async () => {
                this.initSchema();
            });
        } else {
            this.initSchema();
        }
    }

    initSchema() {
        this.ctx.storage.sql.exec(`
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at INTEGER NOT NULL,
                name TEXT NOT NULL,
                email TEXT NOT NULL,
                topic TEXT NOT NULL DEFAULT 'other',
                project TEXT NOT NULL DEFAULT '',
                message TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'new',
                note TEXT NOT NULL DEFAULT '',
                read_at INTEGER,
                email_status TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status, created_at DESC);
        `);
    }

    getDailyCount(now = Date.now()) {
        const start = now - DAY_MS;
        const rows = this.ctx.storage.sql
            .exec('SELECT COUNT(*) as count FROM messages WHERE created_at >= ?', start)
            .toArray();
        return Number(rows[0]?.count || 0);
    }

    getCounts() {
        const rows = this.ctx.storage.sql
            .exec('SELECT status, read_at, COUNT(*) as count FROM messages GROUP BY status, read_at IS NULL')
            .toArray();
        const counts = { total: 0, unread: 0, new: 0, follow_up: 0, replied: 0, archived: 0 };
        for (const r of rows) {
            const c = Number(r.count || 0);
            counts.total += c;
            if (r.status in counts) counts[r.status] += c;
            if (r.read_at === null && r.status !== 'archived') counts.unread += c;
        }
        return counts;
    }

    prune(days = DEFAULT_RETENTION_DAYS) {
        const cutoff = Date.now() - Math.max(1, Number(days) || DEFAULT_RETENTION_DAYS) * DAY_MS;
        this.ctx.storage.sql.exec('DELETE FROM messages WHERE created_at < ?', cutoff);
        return { pruned: true, cutoff };
    }

    async fetch(request) {
        const url = new URL(request.url);
        const path = url.pathname;
        const method = request.method;

        if (path === '/submit' && method === 'POST') {
            const body = await request.json();
            const cap = Number(this.env?.CONTACT_DAILY_CAP) || DEFAULT_DAILY_CAP;
            if (this.getDailyCount() >= cap) {
                return jsonResponse({ ok: false, error: 'Too many messages received today. Please try again tomorrow.' }, 429);
            }
            const createdAt = Date.now();
            this.ctx.storage.sql.exec(
                `INSERT INTO messages (created_at, name, email, topic, project, message, status, note, email_status)
                 VALUES (?, ?, ?, ?, ?, ?, 'new', '', 'pending')`,
                createdAt,
                body.name,
                body.email,
                body.topic,
                body.project || '',
                body.message
            );
            const idRow = this.ctx.storage.sql.exec('SELECT last_insert_rowid() as id').toArray();
            const id = Number(idRow[0]?.id || 0);
            return jsonResponse({
                ok: true,
                message: toMessage({
                    id,
                    created_at: createdAt,
                    name: body.name,
                    email: body.email,
                    topic: body.topic,
                    project: body.project || '',
                    message: body.message,
                    status: 'new',
                    note: '',
                    read_at: null,
                    email_status: 'pending'
                })
            }, 201);
        }

        if (path === '/email-status' && method === 'POST') {
            const { id, emailStatus } = await request.json();
            this.ctx.storage.sql.exec('UPDATE messages SET email_status = ? WHERE id = ?', String(emailStatus || ''), Number(id));
            return jsonResponse({ ok: true });
        }

        if (path === '/list' && method === 'GET') {
            const status = url.searchParams.get('status') || '';
            const topic = url.searchParams.get('topic') || '';
            const clauses = [];
            const params = [];
            if (status && CONTACT_STATUSES.includes(status)) {
                clauses.push('status = ?');
                params.push(status);
            }
            if (topic && TOPIC_MAP.has(topic)) {
                clauses.push('topic = ?');
                params.push(topic);
            }
            const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
            const rows = this.ctx.storage.sql
                .exec(`SELECT * FROM messages ${where} ORDER BY created_at DESC LIMIT 500`, ...params)
                .toArray();
            return jsonResponse({
                ok: true,
                messages: rows.map(toMessage),
                counts: this.getCounts(),
                topics: CONTACT_TOPICS
            });
        }

        if (path === '/counts' && method === 'GET') {
            return jsonResponse({ ok: true, counts: this.getCounts() });
        }

        if (path === '/update' && method === 'PATCH') {
            const body = await request.json();
            const id = Number(body.id);
            if (!Number.isFinite(id) || id <= 0) return jsonResponse({ ok: false, error: 'Invalid id' }, 400);
            const existing = this.ctx.storage.sql.exec('SELECT * FROM messages WHERE id = ?', id).toArray()[0];
            if (!existing) return jsonResponse({ ok: false, error: 'Not found' }, 404);

            const status = body.status && CONTACT_STATUSES.includes(body.status) ? body.status : existing.status;
            const note = body.note !== undefined ? sanitizeText(body.note, 2000) : existing.note;
            let readAt = existing.read_at;
            if (body.read === true && !readAt) readAt = Date.now();
            if (body.read === false) readAt = null;

            this.ctx.storage.sql.exec(
                'UPDATE messages SET status = ?, note = ?, read_at = ? WHERE id = ?',
                status,
                note,
                readAt,
                id
            );
            const updated = this.ctx.storage.sql.exec('SELECT * FROM messages WHERE id = ?', id).toArray()[0];
            return jsonResponse({ ok: true, message: toMessage(updated), counts: this.getCounts() });
        }

        if (path === '/delete' && method === 'DELETE') {
            const id = Number(url.searchParams.get('id'));
            if (!Number.isFinite(id) || id <= 0) return jsonResponse({ ok: false, error: 'Invalid id' }, 400);
            this.ctx.storage.sql.exec('DELETE FROM messages WHERE id = ?', id);
            return jsonResponse({ ok: true, counts: this.getCounts() });
        }

        if (path === '/prune' && method === 'POST') {
            return jsonResponse(this.prune(Number(this.env?.CONTACT_RETENTION_DAYS) || DEFAULT_RETENTION_DAYS));
        }

        return new Response('Not found', { status: 404 });
    }
}

function getInboxStub(env) {
    if (!env?.CONTACT_INBOX) return null;
    const id = env.CONTACT_INBOX.idFromName('default');
    return env.CONTACT_INBOX.get(id);
}

/** Public `POST /api/contact` handler. */
export async function handlePublicContact(request, env, fetchImpl = fetch) {
    if (request.method === 'GET') {
        // Expose lightweight config (topics + optional Turnstile site key) to the client drawer.
        return jsonResponse({
            ok: true,
            topics: CONTACT_TOPICS,
            turnstileSiteKey: env?.TURNSTILE_SITE_KEY || ''
        });
    }
    if (request.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405 });
    }

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (env?.CONTACT_RATE_LIMIT?.limit) {
        const { success } = await env.CONTACT_RATE_LIMIT.limit({ key: `contact:${ip}` });
        if (!success) {
            return jsonResponse({ ok: false, error: 'Please wait a moment before sending another message.' }, 429);
        }
    }

    let body;
    try {
        body = await request.json();
    } catch {
        return jsonResponse({ ok: false, error: 'Invalid JSON payload.' }, 400);
    }

    const check = validateContactPayload(body);
    if (!check.ok) {
        return jsonResponse({ ok: false, field: check.field, error: check.error }, 400);
    }
    if (check.spam) {
        // Pretend success for bots hitting the honeypot field.
        return jsonResponse({ ok: true, message: 'Thanks for reaching out.' });
    }

    const turnstile = await verifyTurnstile(body.turnstileToken, env?.TURNSTILE_SECRET, ip, fetchImpl);
    if (!turnstile.ok) {
        return jsonResponse({ ok: false, error: turnstile.error }, 400);
    }

    const stub = getInboxStub(env);
    if (!stub) {
        return jsonResponse({ ok: false, error: 'Contact inbox is not configured.' }, 503);
    }

    const storeRes = await stub.fetch(new Request('https://inbox.internal/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(check.data)
    }));
    const stored = await storeRes.json();
    if (!storeRes.ok || !stored.ok) {
        return jsonResponse({ ok: false, error: stored.error || 'Could not save message.' }, storeRes.status || 500);
    }

    // Store first, notify second so a failed email never loses the message.
    const emailStatus = await sendNotificationEmail(env, stored.message);
    await stub.fetch(new Request('https://inbox.internal/email-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: stored.message.id, emailStatus })
    }));

    return jsonResponse({
        ok: true,
        id: stored.message.id,
        message: 'Message sent. Thanks for reaching out.'
    }, 201);
}

/** Authenticated `/api/admin/messages` handler. */
export async function handleAdminMessages(request, env, url) {
    const stub = getInboxStub(env);
    if (!stub) {
        return jsonResponse({ ok: false, error: 'CONTACT_INBOX binding is not configured.' }, 503);
    }

    if (request.method === 'GET') {
        const format = url.searchParams.get('format') || '';
        if (url.searchParams.get('summary') === '1') {
            return stub.fetch(new Request('https://inbox.internal/counts'));
        }
        const qs = new URLSearchParams();
        if (url.searchParams.get('status')) qs.set('status', url.searchParams.get('status'));
        if (url.searchParams.get('topic')) qs.set('topic', url.searchParams.get('topic'));
        const listRes = await stub.fetch(new Request(`https://inbox.internal/list?${qs.toString()}`));
        const data = await listRes.json();
        if (format === 'csv') {
            return new Response(buildCsv(data.messages || []), {
                status: 200,
                headers: {
                    'Content-Type': 'text/csv; charset=utf-8',
                    'Content-Disposition': 'attachment; filename="ryanmarch-messages.csv"',
                    'Cache-Control': 'no-store'
                }
            });
        }
        if (format === 'vcf') {
            const id = Number(url.searchParams.get('id'));
            const msg = (data.messages || []).find(m => m.id === id);
            if (!msg) return new Response('Not found', { status: 404 });
            const safeSlug = String(msg.name || 'contact').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'contact';
            return new Response(buildVCard(msg), {
                status: 200,
                headers: {
                    'Content-Type': 'text/vcard; charset=utf-8',
                    'Content-Disposition': `attachment; filename="${safeSlug}.vcf"`,
                    'Cache-Control': 'no-store'
                }
            });
        }
        return jsonResponse(data, listRes.status);
    }

    if (request.method === 'PATCH') {
        const body = await request.json();
        return stub.fetch(new Request('https://inbox.internal/update', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        }));
    }

    if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        if (body.action === 'test-email') {
            const emailStatus = await sendNotificationEmail(env, {
                id: 0,
                name: 'Test Notification',
                email: env.CONTACT_TO || CONTACT_TO,
                topic: 'other',
                project: '',
                message: 'This is a test notification from ryanmarch.me /admin/messages.',
                createdAt: Date.now()
            });
            return jsonResponse({ ok: emailStatus === 'sent', emailStatus });
        }
        return jsonResponse({ ok: false, error: 'Unknown action' }, 400);
    }

    if (request.method === 'DELETE') {
        const id = url.searchParams.get('id') || '';
        return stub.fetch(new Request(`https://inbox.internal/delete?id=${encodeURIComponent(id)}`, {
            method: 'DELETE'
        }));
    }

    return new Response('Method Not Allowed', { status: 405 });
}

/** Called from the Worker scheduled() cron to prune expired messages. */
export async function pruneContactInbox(env) {
    const stub = getInboxStub(env);
    if (!stub) return { skipped: true };
    try {
        const res = await stub.fetch(new Request('https://inbox.internal/prune', { method: 'POST' }));
        return await res.json();
    } catch {
        return { skipped: true };
    }
}
