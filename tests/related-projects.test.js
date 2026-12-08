import { describe, it, expect } from 'vitest';
import { pickNextProject } from '../public/assets/js/related-projects.js';

const project = (id, labels, extra = {}) => ({ id, hasExtendedContent: true, tags: labels.map(label => ({ label })), ...extra });

const projects = [
    project('song', ['Audio', 'Mixing', 'Archive']),
    project('app', ['Web App', 'Archive']),
    project('podcast', ['Audio']),
    project('remix', ['Audio', 'Mixing']),
    project('lonely', ['Travel'])
];

describe('pickNextProject', () => {
    it('prefers the project sharing the most tags', () => {
        expect(pickNextProject(projects, 'song').id).toBe('remix');
    });

    it('falls back to the next in the list when nothing is related, ignoring status tags', () => {
        expect(pickNextProject(projects, 'app').id).toBe('podcast');
        expect(pickNextProject(projects, 'lonely').id).toBe('song');
    });

    it('skips projects already seen, until everything has been', () => {
        expect(pickNextProject(projects, 'remix', new Set(['song'])).id).toBe('podcast');
        expect(pickNextProject(projects, 'song', new Set(projects.map(p => p.id))).id).toBe('remix');
    });

    it('never suggests unpublished projects or ones without a write-up', () => {
        const list = [project('a', ['X']), project('b', ['X'], { unpublished: true }), project('c', ['X'], { hasExtendedContent: false }), project('d', [])];
        expect(pickNextProject(list, 'a').id).toBe('d');
        expect(pickNextProject([list[0]], 'a')).toBeNull();
    });
});
