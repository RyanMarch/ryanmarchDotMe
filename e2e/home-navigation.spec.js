import { test, expect } from '@playwright/test';

// On a direct project visit the Worker parks the home page in <template>s; going home must unpark it, not reload.
test.use({ viewport: { width: 390, height: 844 } });

for (const [name, selector] of [['header logo', '.slim-header-brand'], ['Back to Home button', '.project-detail-back-btn']]) {
    test(`${name} on a directly loaded project page shows the home page, at the top`, async ({ page }) => {
        await page.goto('/project/rentpress/');
        await page.evaluate(() => { window.sameDocument = true; window.scrollTo(0, document.body.scrollHeight); });
        await page.click(selector);

        await expect(page).toHaveURL(/\/$/);
        await expect(page.locator('.top-row')).toBeVisible();
        await expect(page.locator('.destination-card').first()).toBeVisible();
        expect(await page.evaluate(() => window.sameDocument)).toBe(true);
        expect(await page.evaluate(() => window.scrollY)).toBe(0);
    });
}
