import { defineConfig } from '@playwright/test';

export default defineConfig({
    testDir: './test/browser',
    testMatch: '**/*.e2e.ts',
    forbidOnly: !!process.env.CI,
    projects: [
        { name: 'chromium', use: { browserName: 'chromium' } },
        { name: 'firefox', use: { browserName: 'firefox' } },
        { name: 'webkit', use: { browserName: 'webkit' } },
    ],
});
