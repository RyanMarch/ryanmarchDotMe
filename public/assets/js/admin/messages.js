// Admin Messages inbox view: calm, email-client-style reading pane with quiet controls.
import { api, clearApiCache, esc, relativeTime, send } from './util.js';
import { confirmDialog, toast } from './ui.js';

const STATUS_LABELS = {
    new: 'New',
    follow_up: 'Follow up',
    replied: 'Replied',
    archived: 'Archived'
};

const TOPIC_LABELS = {
    work: 'Work / Product',
    project: 'Question about a project',
    feedback: 'Feedback or bug report',
    other: 'Something else'
};

const ICONS = {
    reply: '<svg class="msg-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 14-5-5 5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>',
    more: '<svg class="msg-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg>',
    contact: '<svg class="msg-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><path d="M18 8v6M15 11h6"/></svg>',
    mail: '<svg class="msg-ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>',
    note: '<svg class="msg-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>',
    trash: '<svg class="msg-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>',
    download: '<svg class="msg-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
    send: '<svg class="msg-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>'
};

const state = {
    status: '',
    topic: '',
    selectedId: null,
    noteOpen: false,
    messages: [],
    counts: { total: 0, unread: 0, new: 0, follow_up: 0, replied: 0, archived: 0 }
};

function emitCounts(counts) {
    window.dispatchEvent(new CustomEvent('admin:messages-counts', { detail: counts || {} }));
}

function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return (parts[0]?.slice(0, 2) || '?').toUpperCase();
}

function subjectLine(msg) {
    const topic = TOPIC_LABELS[msg.topic] || msg.topic || 'Message';
    return msg.project ? `${topic} · ${msg.project}` : topic;
}

function emailDeliveryNote(emailStatus) {
    if (!emailStatus) return '';
    if (emailStatus === 'sent') return '<span class="msg-meta-ok">Emailed</span>';
    if (emailStatus === 'pending') return '<span class="msg-meta-muted">Email pending</span>';
    if (emailStatus.startsWith('skipped')) return '<span class="msg-meta-muted">Inbox only</span>';
    return `<span class="msg-meta-warn" title="${esc(emailStatus)}">Email failed</span>`;
}

function buildQuery() {
    const qs = new URLSearchParams();
    if (state.status) qs.set('status', state.status);
    if (state.topic) qs.set('topic', state.topic);
    const s = qs.toString();
    return s ? `?${s}` : '';
}

function renderList(container) {
    const listEl = container.querySelector('#msg-list');
    if (!listEl) return;
    if (!state.messages.length) {
        listEl.innerHTML =  /*html*/`<div class="msg-empty">No messages yet.</div>`;
        return;
    }
    listEl.innerHTML =  /*html*/state.messages.map(m => {
        const active = m.id === state.selectedId ? ' is-selected' : '';
        const unread = !m.readAt ? ' is-unread' : '';
        const preview = esc((m.message || '').replace(/\s+/g, ' ').slice(0, 100));
        const sub = m.project || TOPIC_LABELS[m.topic] || m.topic;
        const statusTag = (m.status === 'follow_up' || m.status === 'replied')
            ? `<span class="msg-row-tag">${esc(STATUS_LABELS[m.status])}</span>`
            : '';
        return `<button type="button" class="msg-row${active}${unread}" data-msg-id="${m.id}">
            <div class="msg-row-top">
                <span class="msg-row-name">${esc(m.name)}</span>
                <span class="msg-row-time">${esc(relativeTime(new Date(m.createdAt).toISOString()))}</span>
            </div>
            <div class="msg-row-sub">
                <span>${esc(sub)}</span>${statusTag}
            </div>
            <div class="msg-row-preview">${preview}${m.message.length > 100 ? '…' : ''}</div>
        </button>`;
    }).join('');
}

function renderDetail(container) {
    const detailEl = container.querySelector('#msg-detail');
    if (!detailEl) return;
    const msg = state.messages.find(m => m.id === state.selectedId);
    if (!msg) {
        detailEl.innerHTML =  /*html*/`<div class="msg-empty">Select a message to read.</div>`;
        return;
    }

    const statusOptions = Object.entries(STATUS_LABELS)
        .map(([val, label]) => `<option value="${val}"${msg.status === val ? ' selected' : ''}>${label}</option>`)
        .join('');
    const sentDate = new Date(msg.createdAt).toLocaleString(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit'
    });
    const replySubject = encodeURIComponent(msg.project ? `Re: ${msg.project}` : 'Re: Your message on ryanmarch.me');
    const showNote = state.noteOpen || Boolean(msg.note);

    detailEl.innerHTML =  /*html*/`
        <div class="msg-subject-bar">
            <h3 class="msg-subject">${esc(subjectLine(msg))}</h3>
            <div class="msg-actions">
                <select id="msg-status-select" class="msg-quiet-select" data-id="${msg.id}" aria-label="Message status">${statusOptions}</select>
                <a class="msg-action-btn msg-action-primary" href="mailto:${esc(msg.email)}?subject=${replySubject}">${ICONS.reply}<span>Reply</span></a>
                <details class="msg-menu">
                    <summary class="msg-action-btn msg-action-icon" aria-label="More actions">${ICONS.more}</summary>
                    <div class="msg-menu-panel">
                        <a href="/api/admin/messages?format=vcf&id=${msg.id}" download>${ICONS.contact}<span>Save contact (.vcf)</span></a>
                        <button type="button" data-action="toggle-read" data-id="${msg.id}">
                            ${ICONS.mail}<span>${msg.readAt ? 'Mark as unread' : 'Mark as read'}</span>
                        </button>
                        <button type="button" data-action="toggle-note">
                            ${ICONS.note}<span>${showNote ? 'Hide private note' : 'Add private note'}</span>
                        </button>
                        <hr>
                        <button type="button" class="is-danger" data-action="delete" data-id="${msg.id}">${ICONS.trash}<span>Delete message</span></button>
                    </div>
                </details>
            </div>
        </div>

        <div class="msg-sender-row">
            <div class="msg-avatar" aria-hidden="true">${esc(initials(msg.name))}</div>
            <div class="msg-sender-info">
                <div class="msg-sender-line">
                    <strong>${esc(msg.name)}</strong>
                    <a href="mailto:${esc(msg.email)}?subject=${replySubject}">&lt;${esc(msg.email)}&gt;</a>
                </div>
                <div class="msg-sender-meta">
                    <span>${esc(sentDate)}</span>
                    ${emailDeliveryNote(msg.emailStatus) ? `<span>·</span>${emailDeliveryNote(msg.emailStatus)}` : ''}
                </div>
            </div>
        </div>

        <div class="msg-body">${esc(msg.message)}</div>

        <div class="msg-note-wrap">
            ${showNote ? `
                <div class="msg-note-box">
                    <label for="msg-note-input">Private note</label>
                    <textarea id="msg-note-input" rows="2" placeholder="Add context or follow-up reminder…">${esc(msg.note || '')}</textarea>
                    <div class="msg-note-actions">
                        <button type="button" class="msg-action-btn" data-action="save-note" data-id="${msg.id}">Save note</button>
                    </div>
                </div>
            ` : `
                <button type="button" class="msg-add-note-link" data-action="toggle-note">${ICONS.note}<span>Add private note</span></button>
            `}
        </div>
    `;
}

function renderSummary(container) {
    const el = container.querySelector('#msg-counts');
    if (!el) return;
    const c = state.counts;
    el.textContent = c.unread > 0
        ? `${c.unread} unread`
        : `${c.total || 0} ${c.total === 1 ? 'message' : 'messages'}`;
}

async function refresh(container) {
    clearApiCache();
    const res = await api(`/api/admin/messages${buildQuery()}`);
    if (!res.ok) {
        const listEl = container.querySelector('#msg-list');
        if (listEl) listEl.innerHTML =  /*html*/`<div class="msg-empty">${esc(res.body?.error || 'Could not load messages.')}</div>`;
        return;
    }
    state.messages = res.body?.messages || [];
    state.counts = res.body?.counts || state.counts;
    emitCounts(state.counts);
    if (state.selectedId && !state.messages.some(m => m.id === state.selectedId)) {
        state.selectedId = state.messages[0]?.id || null;
        state.noteOpen = false;
    } else if (!state.selectedId && state.messages.length) {
        state.selectedId = state.messages[0].id;
    }
    renderSummary(container);
    renderList(container);
    renderDetail(container);
}

async function patchMessage(container, payload, successMsg) {
    const res = await send('/api/admin/messages', 'PATCH', payload);
    if (!res.ok) {
        toast(res.body?.error || 'Update failed.', { type: 'error' });
        return;
    }
    const updated = res.body.message;
    const idx = state.messages.findIndex(m => m.id === updated.id);
    if (idx !== -1) state.messages[idx] = updated;
    if (res.body.counts) {
        state.counts = res.body.counts;
        emitCounts(state.counts);
    }
    if (state.status && updated.status !== state.status) {
        state.messages = state.messages.filter(m => m.id !== updated.id);
        state.selectedId = state.messages[0]?.id || null;
    }
    renderSummary(container);
    renderList(container);
    renderDetail(container);
    if (successMsg) toast(successMsg);
}

export async function render(container) {
    container.innerHTML =  /*html*/`
        <div class="card msg-shell">
            <div class="msg-toolbar">
                <div class="msg-toolbar-left">
                    <h2>Messages</h2>
                    <span id="msg-counts" class="msg-counts"></span>
                </div>
                <div class="msg-toolbar-actions">
                    <select id="msg-filter-status" class="msg-quiet-select" aria-label="Filter by status">
                        <option value="">All statuses</option>
                        <option value="new">New</option>
                        <option value="follow_up">Follow up</option>
                        <option value="replied">Replied</option>
                        <option value="archived">Archived</option>
                    </select>
                    <select id="msg-filter-topic" class="msg-quiet-select" aria-label="Filter by topic">
                        <option value="">All topics</option>
                        <option value="work">Work / Product</option>
                        <option value="project">Question about a project</option>
                        <option value="feedback">Feedback or bug report</option>
                        <option value="other">Something else</option>
                    </select>
                    <details class="msg-menu">
                        <summary class="msg-action-btn msg-action-icon" aria-label="Inbox options">${ICONS.more}</summary>
                        <div class="msg-menu-panel">
                            <a href="/api/admin/messages?format=csv" download>${ICONS.download}<span>Export all (.csv)</span></a>
                            <button type="button" id="msg-test-email">${ICONS.send}<span>Send test email</span></button>
                        </div>
                    </details>
                </div>
            </div>
            <div class="msg-layout">
                <div id="msg-list" class="msg-list" role="region" aria-label="Message list">
                    <div class="msg-empty">Loading…</div>
                </div>
                <div id="msg-detail" class="msg-detail" role="region" aria-label="Message detail">
                    <div class="msg-empty">Select a message to read.</div>
                </div>
            </div>
        </div>
    `;

    container.querySelector('#msg-filter-status').value = state.status;
    container.querySelector('#msg-filter-topic').value = state.topic;

    container.querySelector('#msg-filter-status').addEventListener('change', e => {
        state.status = e.target.value;
        void refresh(container);
    });
    container.querySelector('#msg-filter-topic').addEventListener('change', e => {
        state.topic = e.target.value;
        void refresh(container);
    });
    container.querySelector('#msg-test-email').addEventListener('click', async e => {
        const btn = e.currentTarget;
        const menu = btn.closest('details');
        if (menu) menu.open = false;
        btn.disabled = true;
        try {
            const res = await send('/api/admin/messages', 'POST', { action: 'test-email' });
            if (res.ok && res.body?.ok) {
                toast('Test email sent to hello@ryanmarch.me.');
            } else {
                toast(`Test email failed: ${res.body?.emailStatus || res.body?.error || 'unknown'}`, { type: 'error' });
            }
        } finally {
            btn.disabled = false;
        }
    });

    container.addEventListener('click', async e => {
        // Close open dropdown menus when clicking outside them.
        if (!e.target.closest('.msg-menu')) {
            container.querySelectorAll('.msg-menu[open]').forEach(d => { d.open = false; });
        }

        const row = e.target.closest('.msg-row');
        if (row) {
            const id = Number(row.dataset.msgId);
            state.selectedId = id;
            state.noteOpen = false;
            renderList(container);
            renderDetail(container);
            const msg = state.messages.find(m => m.id === id);
            if (msg && !msg.readAt) {
                await patchMessage(container, { id, read: true });
            }
            return;
        }

        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const menu = btn.closest('details');
        if (menu) menu.open = false;
        const id = Number(btn.dataset.id);
        const action = btn.dataset.action;

        if (action === 'toggle-note') {
            state.noteOpen = !state.noteOpen;
            renderDetail(container);
            if (state.noteOpen) container.querySelector('#msg-note-input')?.focus();
        } else if (action === 'save-note') {
            const note = container.querySelector('#msg-note-input')?.value ?? '';
            await patchMessage(container, { id, note }, 'Note saved.');
        } else if (action === 'toggle-read') {
            const msg = state.messages.find(m => m.id === id);
            if (msg) await patchMessage(container, { id, read: !msg.readAt });
        } else if (action === 'delete') {
            const ok = await confirmDialog({
                title: 'Delete message?',
                message: 'This permanently removes the message and its notes.',
                confirmLabel: 'Delete',
                danger: true
            });
            if (!ok) return;
            const res = await send(`/api/admin/messages?id=${id}`, 'DELETE');
            if (!res.ok) {
                toast(res.body?.error || 'Could not delete message.', { type: 'error' });
                return;
            }
            toast('Message deleted.');
            if (state.selectedId === id) state.selectedId = null;
            await refresh(container);
        }
    });

    container.addEventListener('change', async e => {
        if (e.target.id === 'msg-status-select') {
            const id = Number(e.target.dataset.id);
            await patchMessage(container, { id, status: e.target.value }, 'Status updated.');
        }
    });

    await refresh(container);
}
