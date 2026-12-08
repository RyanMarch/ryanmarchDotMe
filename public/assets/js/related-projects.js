// Picks the project shown in the "Keep exploring" card at the bottom of a write-up.

// Tags that describe a project's status, not its subject, so sharing one doesn't make two projects related.
const STATUS_TAGS = new Set(['archive', 'recently updated', 'completed', 'project']);

const subjects = (project) => (project.tags || [])
    .map(t => t.label.toLowerCase())
    .filter(label => !STATUS_TAGS.has(label));

/**
 * The write-up sharing the most subject tags with the current one. Ties, and projects with nothing
 * related, go to whichever comes soonest after the current project in list order (wrapping around).
 * Projects in `seen` are skipped until there is nothing else, so repeated clicks don't go in circles.
 */
export function pickNextProject(projects, currentId, seen = new Set()) {
    const writeups = projects.filter(p => p.hasExtendedContent && !p.unpublished);
    const at = writeups.findIndex(p => p.id === currentId);
    if (at === -1) return null;

    const others = [...writeups.slice(at + 1), ...writeups.slice(0, at)];
    const unseen = others.filter(p => !seen.has(p.id));
    const wanted = new Set(subjects(writeups[at]));
    const score = (p) => subjects(p).filter(label => wanted.has(label)).length;

    // The sort is stable, so equal scores keep list order
    return [...(unseen.length ? unseen : others)].sort((a, b) => score(b) - score(a))[0] || null;
}
