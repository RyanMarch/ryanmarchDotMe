import { execSync } from 'child_process';

const quiet = { stdio: ['ignore', 'pipe', 'ignore'] };

/**
 * Cloudflare builds from a shallow clone, where every file appears to have changed in the latest commit.
 * Fetches the rest of the history if needed and reports whether per-file dates can be trusted.
 */
export function ensureFullHistory(run = execSync) {
  const isShallow = () => run('git rev-parse --is-shallow-repository', quiet).toString().trim() === 'true';
  try {
    if (!isShallow()) return true;
    run('git fetch --unshallow --quiet', { ...quiet, timeout: 60000 });
    return !isShallow();
  } catch {
    return false;
  }
}

let fullHistory;

/**
 * Gets the last modification date of a file from Git history.
 * Returns null when the history is incomplete (no date is better than a wrong one),
 * and the build date when git has nothing for the file.
 */
export function getGitLastMod(filePath, fallbackDate, run = execSync) {
  fullHistory ??= ensureFullHistory(run);
  if (!fullHistory) return null;
  try {
    const stdout = run(`git log -1 --format=%cs -- "public/${filePath}"`, quiet);
    const dateStr = stdout.toString().trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return dateStr;
    }
  } catch {
    // Fail silently, fallback to build date
  }
  return fallbackDate;
}

/**
 * Builds the sitemap XML string based on active projects.
 */
export function buildSitemapXml(projects, today, lastModGetter = getGitLastMod) {
  const lastModTag = (file) => {
    const date = lastModGetter(file, today);
    return date ? `<lastmod>${date}</lastmod>` : '';
  };

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
  xml += `  <url><loc>https://ryanmarch.me/</loc>${lastModTag('index.html')}<priority>1.0</priority></url>\n`;

  for (const project of projects) {
    if (project.hasExtendedContent && !project.unpublished) {
      const projectFile = `content/${project.id}/index.html`;
      xml += `  <url><loc>https://ryanmarch.me/project/${project.id}/</loc>${lastModTag(projectFile)}<priority>0.8</priority></url>\n`;
    }
  }

  xml += '</urlset>\n';
  return xml;
}
