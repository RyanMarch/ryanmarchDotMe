import { describe, it, expect, vi } from 'vitest';
import {
    ContactInbox,
    CONTACT_FROM,
    CONTACT_TO,
    buildCsv,
    buildMimeEmail,
    buildVCard,
    formatContactEmailText,
    handleAdminMessages,
    handlePublicContact,
    validateContactPayload
} from '../contact-inbox.js';

function makeSqlStorage() {
    let nextId = 1;
    const rows = [];
    return {
        sql: {
            exec(query, ...params) {
                const q = query.trim().replace(/\s+/g, ' ');
                if (/^CREATE TABLE|^CREATE INDEX/i.test(q)) {
                    return { toArray: () => [] };
                }
                if (/^SELECT COUNT\(\*\) as count FROM messages WHERE created_at >= \?/i.test(q)) {
                    const cutoff = params[0];
                    const count = rows.filter(r => r.created_at >= cutoff).length;
                    return { toArray: () => [{ count }] };
                }
                if (/^SELECT status, read_at, COUNT\(\*\) as count FROM messages/i.test(q)) {
                    const groups = new Map();
                    for (const r of rows) {
                        const key = `${r.status}|${r.read_at === null}`;
                        const existing = groups.get(key) || { status: r.status, read_at: r.read_at, count: 0 };
                        existing.count += 1;
                        groups.set(key, existing);
                    }
                    return { toArray: () => [...groups.values()] };
                }
                if (/^INSERT INTO messages/i.test(q)) {
                    const row = {
                        id: nextId++,
                        created_at: params[0],
                        name: params[1],
                        email: params[2],
                        topic: params[3],
                        project: params[4],
                        message: params[5],
                        status: 'new',
                        note: '',
                        read_at: null,
                        email_status: 'pending'
                    };
                    rows.push(row);
                    return { toArray: () => [] };
                }
                if (/^SELECT last_insert_rowid\(\) as id/i.test(q)) {
                    return { toArray: () => [{ id: nextId - 1 }] };
                }
                if (/^UPDATE messages SET email_status = \? WHERE id = \?/i.test(q)) {
                    const row = rows.find(r => r.id === params[1]);
                    if (row) row.email_status = params[0];
                    return { toArray: () => [] };
                }
                if (/^SELECT \* FROM messages WHERE id = \?/i.test(q)) {
                    const row = rows.find(r => r.id === params[0]);
                    return { toArray: () => (row ? [{ ...row }] : []) };
                }
                if (/^SELECT \* FROM messages/i.test(q)) {
                    let result = [...rows];
                    if (/status = \?/i.test(q) && /topic = \?/i.test(q)) {
                        result = result.filter(r => r.status === params[0] && r.topic === params[1]);
                    } else if (/status = \?/i.test(q)) {
                        result = result.filter(r => r.status === params[0]);
                    } else if (/topic = \?/i.test(q)) {
                        result = result.filter(r => r.topic === params[0]);
                    }
                    result.sort((a, b) => b.created_at - a.created_at);
                    return { toArray: () => result.map(r => ({ ...r })) };
                }
                if (/^UPDATE messages SET status = \?, note = \?, read_at = \? WHERE id = \?/i.test(q)) {
                    const row = rows.find(r => r.id === params[3]);
                    if (row) {
                        row.status = params[0];
                        row.note = params[1];
                        row.read_at = params[2];
                    }
                    return { toArray: () => [] };
                }
                if (/^DELETE FROM messages WHERE id = \?/i.test(q)) {
                    const idx = rows.findIndex(r => r.id === params[0]);
                    if (idx !== -1) rows.splice(idx, 1);
                    return { toArray: () => [] };
                }
                if (/^DELETE FROM messages WHERE created_at < \?/i.test(q)) {
                    const cutoff = params[0];
                    for (let i = rows.length - 1; i >= 0; i--) {
                        if (rows[i].created_at < cutoff) rows.splice(i, 1);
                    }
                    return { toArray: () => [] };
                }
                throw new Error(`Unexpected SQL in test mock: ${q}`);
            }
        }
    };
}

function makeEnv(overrides = {}) {
    const storage = makeSqlStorage();
    const inbox = new ContactInbox({ storage }, overrides);
    return {
        CONTACT_INBOX: {
            idFromName: () => 'default',
            get: () => inbox
        },
        CONTACT_RATE_LIMIT: {
            limit: vi.fn().mockResolvedValue({ success: true })
        },
        CONTACT_EMAIL: {
            send: vi.fn().mockResolvedValue({ messageId: 'test-1' })
        },
        ...overrides
    };
}

describe('contact-inbox helpers', () => {
    it('validates a normal contact submission', () => {
        const res = validateContactPayload({
            name: 'Ada Lovelace',
            email: 'ada@example.com',
            topic: 'project',
            project: 'Spindex',
            message: 'Love how Spindex handles barcode scanning.'
        });
        expect(res.ok).toBe(true);
        expect(res.spam).toBe(false);
        expect(res.data.topic).toBe('project');
        expect(res.data.project).toBe('Spindex');
    });

    it('flags honeypot submissions as spam without failing', () => {
        const res = validateContactPayload({
            name: 'Bot',
            email: 'bot@example.com',
            message: 'Buy cheap links right now please!',
            website: 'https://spam.example'
        });
        expect(res).toEqual({ ok: true, spam: true });
    });

    it('rejects invalid email or short message', () => {
        expect(validateContactPayload({ name: 'A', email: 'a@b.co', message: 'Hello world!' }).field).toBe('name');
        expect(validateContactPayload({ name: 'Alex', email: 'not-an-email', message: 'Hello world!' }).field).toBe('email');
        expect(validateContactPayload({ name: 'Alex', email: 'alex@example.com', message: 'short' }).field).toBe('message');
    });

    it('builds MIME email with from, to, reply-to, and subject', () => {
        const raw = buildMimeEmail({
            from: CONTACT_FROM,
            to: CONTACT_TO,
            replyTo: 'visitor@example.com',
            subject: 'Hello',
            text: 'Line 1\nLine 2'
        });
        expect(raw).toContain(`From: "ryanmarch.me" <${CONTACT_FROM}>`);
        expect(raw).toContain(`To: <${CONTACT_TO}>`);
        expect(raw).toContain('Reply-To: <visitor@example.com>');
        expect(raw).toContain('Subject: Hello');
        expect(raw).toContain('Line 1\r\nLine 2');
    });

    it('formats email text, vCard, and CSV cleanly', () => {
        const msg = {
            id: 4,
            createdAt: Date.UTC(2026, 11, 21, 12, 0, 0),
            name: 'Jane Doe',
            email: 'jane@example.com',
            topic: 'work',
            topicLabel: 'Work / Product',
            project: 'Ledger',
            message: 'Hello, "world"\nSecond line',
            status: 'new',
            note: 'Recruiter',
            emailStatus: 'sent'
        };
        expect(formatContactEmailText(msg)).toContain('Project: Ledger');
        expect(buildVCard(msg)).toContain('FN:Jane Doe');
        expect(buildVCard(msg)).toContain('N:Doe;Jane;;;');
        expect(buildCsv([msg])).toContain('"Hello, ""world""\nSecond line"');
    });
});

describe('contact-inbox handlers', () => {
    it('stores message first and records sent email status', async () => {
        const env = makeEnv();
        const res = await handlePublicContact(new Request('https://ryanmarch.me/api/contact', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
            body: JSON.stringify({
                name: 'Sam Tester',
                email: 'sam@example.com',
                topic: 'feedback',
                project: 'Mealeasy',
                message: 'The cooking timeline is super helpful.'
            })
        }), env);

        expect(res.status).toBe(201);
        expect(env.CONTACT_EMAIL.send).toHaveBeenCalledTimes(1);
        const call = env.CONTACT_EMAIL.send.mock.calls[0][0];
        expect(call.from).toBe('contact@ryanmarch.me');
        expect(call.to).toBe('hello@ryanmarch.me');
        expect(call.replyTo).toBe('sam@example.com');

        const listRes = await handleAdminMessages(
            new Request('https://ryanmarch.me/api/admin/messages'),
            env,
            new URL('https://ryanmarch.me/api/admin/messages')
        );
        const list = await listRes.json();
        expect(list.messages).toHaveLength(1);
        expect(list.messages[0].emailStatus).toBe('sent');
        expect(list.counts.unread).toBe(1);
    });

    it('keeps the message stored even if email sending fails', async () => {
        const env = makeEnv({
            CONTACT_EMAIL: {
                send: vi.fn().mockRejectedValue(new Error('E_SENDER_DOMAIN_NOT_AVAILABLE'))
            }
        });
        const res = await handlePublicContact(new Request('https://ryanmarch.me/api/contact', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: 'Pat Reader',
                email: 'pat@example.com',
                topic: 'other',
                message: 'Just saying hello from a reader.'
            })
        }), env);

        expect(res.status).toBe(201);
        const listRes = await handleAdminMessages(
            new Request('https://ryanmarch.me/api/admin/messages'),
            env,
            new URL('https://ryanmarch.me/api/admin/messages')
        );
        const list = await listRes.json();
        expect(list.messages).toHaveLength(1);
        expect(list.messages[0].emailStatus).toContain('failed:E_SENDER_DOMAIN_NOT_AVAILABLE');
    });

    it('blocks rate-limited visitors with 429', async () => {
        const env = makeEnv({
            CONTACT_RATE_LIMIT: { limit: vi.fn().mockResolvedValue({ success: false }) }
        });
        const res = await handlePublicContact(new Request('https://ryanmarch.me/api/contact', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: 'Flood Bot',
                email: 'flood@example.com',
                message: 'Spam spam spam spam spam!'
            })
        }), env);
        expect(res.status).toBe(429);
    });

    it('supports admin triage (patch, vcf, csv, delete)', async () => {
        const env = makeEnv();
        await handlePublicContact(new Request('https://ryanmarch.me/api/contact', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: 'Chris Product',
                email: 'chris@example.com',
                topic: 'work',
                message: 'Interested in chatting about a PM role.'
            })
        }), env);

        const patchRes = await handleAdminMessages(
            new Request('https://ryanmarch.me/api/admin/messages', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: 1, status: 'follow_up', note: 'Reply Friday', read: true })
            }),
            env,
            new URL('https://ryanmarch.me/api/admin/messages')
        );
        const patched = await patchRes.json();
        expect(patched.message.status).toBe('follow_up');
        expect(patched.message.note).toBe('Reply Friday');
        expect(patched.counts.unread).toBe(0);

        const vcfRes = await handleAdminMessages(
            new Request('https://ryanmarch.me/api/admin/messages?format=vcf&id=1'),
            env,
            new URL('https://ryanmarch.me/api/admin/messages?format=vcf&id=1')
        );
        expect(vcfRes.headers.get('Content-Type')).toContain('text/vcard');
        expect(await vcfRes.text()).toContain('FN:Chris Product');

        const csvRes = await handleAdminMessages(
            new Request('https://ryanmarch.me/api/admin/messages?format=csv'),
            env,
            new URL('https://ryanmarch.me/api/admin/messages?format=csv')
        );
        expect(csvRes.headers.get('Content-Type')).toContain('text/csv');
        expect(await csvRes.text()).toContain('chris@example.com');

        const delRes = await handleAdminMessages(
            new Request('https://ryanmarch.me/api/admin/messages?id=1', { method: 'DELETE' }),
            env,
            new URL('https://ryanmarch.me/api/admin/messages?id=1')
        );
        expect((await delRes.json()).counts.total).toBe(0);
    });
});
