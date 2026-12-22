import { expect, test } from '@playwright/test';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, createServer } from 'vite';
import cssInjectedByJsPlugin from 'vite-plugin-css-injected-by-js';

declare global {
    interface Window {
        css: Pick<typeof import('virtual:css-injected-by-js'), 'injectCSS' | 'removeCSS'> & {
            loadChunk(): Promise<unknown>;
        };
    }
}

const fixture = fileURLToPath(new URL('./fixture/', import.meta.url));

test.describe('production build', () => {
    const files = new Map<string, string>();

    test.beforeAll(async () => {
        const bundle = await build({
            configFile: false,
            root: fixture,
            logLevel: 'silent',
            plugins: cssInjectedByJsPlugin({ relativeCSSInjection: true }),
            build: { write: false, cssCodeSplit: true },
        });
        if (!('output' in bundle)) throw new Error('Expected a single Vite build');
        for (const file of bundle.output) {
            expect(file.fileName).not.toMatch(/\.css$/);
            files.set('/' + file.fileName, file.type === 'chunk' ? file.code : String(file.source));
        }
    });

    test.beforeEach(async ({ page }) => {
        // Serve the emitted files as-is, including the separately loaded JS chunk.
        await page.route('http://fixture.test/**', async (route) => {
            const path = new URL(route.request().url()).pathname;
            const body = files.get(path);
            if (!body) return route.fulfill({ status: 404 });
            await route.fulfill({ body, contentType: path.endsWith('.html') ? 'text/html' : 'text/javascript' });
        });
        await page.goto('http://fixture.test/index.html');
    });

    test('repeated injection preserves order and cleanup only affects owned nodes', async ({ page }) => {
        const result = await page.evaluate(() => {
            const { injectCSS, removeCSS } = window.css;
            const target = document.body.appendChild(document.createElement('div'));
            const shadow = document.body.appendChild(document.createElement('css-widget')).shadowRoot!;
            injectCSS();
            injectCSS({ target });
            const original = target.querySelector('style');
            const external = target.appendChild(document.createElement('style'));
            external.textContent = '.sample { padding-left: 21px; }';
            injectCSS({ target });
            const stable = target.childNodes.length === 2 && original === target.firstChild;
            removeCSS({ target });
            removeCSS({ target });
            const remaining = [target, shadow, document.head].map((node) => node.querySelectorAll('style').length);
            injectCSS({ target });
            const reinjected = target.querySelectorAll('style').length;
            removeCSS();
            removeCSS();
            return {
                stable,
                remaining,
                reinjected,
                external: external.parentNode === target,
                cleaned: [target, shadow, document.head].map((node) => node.querySelectorAll('style').length),
            };
        });
        expect(result).toEqual({
            stable: true,
            remaining: [1, 1, 1],
            reinjected: 2,
            external: true,
            cleaned: [1, 0, 0],
        });
    });

    test('lazy CSS reaches active roots and reconnecting components catch up', async ({ page }) => {
        const result = await page.evaluate(async () => {
            const first = document.body.appendChild(document.createElement('css-widget'));
            const second = document.body.appendChild(document.createElement('css-widget'));
            const style = getComputedStyle(second.shadowRoot!.querySelector('.sample')!);
            const before = [style.paddingLeft, style.paddingRight];
            first.remove();
            await window.css.loadChunk();
            const removed = first.shadowRoot!.querySelectorAll('style').length;
            const active = [style.paddingLeft, style.paddingRight];
            document.body.appendChild(first);
            const restored = getComputedStyle(first.shadowRoot!.querySelector('.sample')!);
            return { before, removed, active, reconnected: [restored.paddingLeft, restored.paddingRight] };
        });
        expect(result).toEqual({
            before: ['11px', '0px'],
            removed: 0,
            active: ['11px', '17px'],
            reconnected: ['11px', '17px'],
        });
    });
});

test('Vite HMR updates only active roots and preserves the document', async ({ page }) => {
    const root = await mkdtemp(join(tmpdir(), 'vite-css-hmr-'));
    await cp(fixture, root, { recursive: true });
    const server = await createServer({
        configFile: false,
        root,
        logLevel: 'silent',
        plugins: cssInjectedByJsPlugin(),
        server: { host: '127.0.0.1', port: 0 },
    });
    try {
        await server.listen();
        await page.goto(server.resolvedUrls!.local[0]);
        await page.evaluate(() => {
            document.body.innerHTML =
                '<div id="outside" class="sample"></div><css-widget></css-widget><css-widget></css-widget>';
        });
        const samples = page.locator('css-widget .sample');
        await expect(page.locator('#outside')).toHaveCSS('padding-left', '0px');
        await expect(samples.first()).toHaveCSS('padding-left', '11px');
        await expect(samples.last()).toHaveCSS('padding-left', '11px');
        await page.evaluate(() => {
            window.css.removeCSS({ target: document.querySelector('css-widget')!.shadowRoot! });
        });
        await expect(samples.first()).toHaveCSS('padding-left', '0px');
        await writeFile(join(root, 'base.css'), '.sample { padding-left: 23px; }');
        await expect(samples.last()).toHaveCSS('padding-left', '23px');
        await expect(page.locator('#outside')).toHaveCSS('padding-left', '0px');
        await expect(samples.first()).toHaveCSS('padding-left', '0px');
    } finally {
        await server.close();
        await rm(root, { recursive: true, force: true });
    }
});
