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

    test('shares sheets across widgets, including lazy chunks and reconnections', async ({ page }) => {
        const result = await page.evaluate(async () => {
            document.body.innerHTML = `
                <css-widget strategy="adoptedStyleSheets"></css-widget>
                <css-widget strategy="auto"></css-widget>
                <css-widget></css-widget>
            `;
            const [a, b, tags] = Array.from(document.querySelectorAll('css-widget'), (widget) => widget.shadowRoot!);
            const first = a.adoptedStyleSheets[0];
            window.css.injectCSS({ target: a, strategy: 'adoptedStyleSheets' });
            const shared = !!first && a.adoptedStyleSheets.length === 1 && first === b.adoptedStyleSheets[0];
            a.host.remove();
            await window.css.loadChunk();
            const removed = a.adoptedStyleSheets.length;
            document.body.appendChild(a.host);
            const [base, lazy] = b.adoptedStyleSheets;
            const reconnected =
                a.adoptedStyleSheets.length === 2 &&
                a.adoptedStyleSheets[0] === first &&
                base === first &&
                !!lazy &&
                a.adoptedStyleSheets[1] === lazy;
            const computed = [a, b, tags].map((root) => getComputedStyle(root.querySelector('.sample')!).paddingRight);
            const styles = [a, b, tags].map((root) => root.querySelectorAll('style').length);
            window.css.removeCSS();
            const remaining = [a, b, tags].map(
                (root) => root.adoptedStyleSheets.length + root.querySelectorAll('style').length
            );
            return { shared, removed, reconnected, computed, styles, remaining };
        });
        expect(result).toEqual({
            shared: true,
            removed: 0,
            reconnected: true,
            computed: ['17px', '17px', '17px'],
            styles: [0, 0, 2],
            remaining: [0, 0, 0],
        });
    });

    test('auto respects third-party cascade and explicit strategy changes preserve sheet order', async ({ page }) => {
        const states = await page.evaluate(() => {
            const target = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
            target.innerHTML = '<div class="sample"></div>';
            const style = getComputedStyle(target.querySelector('.sample')!);
            const first = new CSSStyleSheet();
            const second = new CSSStyleSheet();
            second.replaceSync('.sample { padding-left: 32px }');
            target.adoptedStyleSheets = [first, second];
            const state = () => ({
                ordered: target.adoptedStyleSheets[0] === first && target.adoptedStyleSheets[1] === second,
                sheets: target.adoptedStyleSheets.length,
                tags: target.querySelectorAll('style').length,
                padding: style.paddingLeft,
            });
            window.css.injectCSS({ target, strategy: 'auto' });
            const auto = state();
            window.css.injectCSS({ target, strategy: 'adoptedStyleSheets' });
            const explicit = state();
            window.css.injectCSS({ target, strategy: 'styleTag' });
            const restored = state();
            window.css.removeCSS({ target });
            return [auto, explicit, restored, state()];
        });
        expect(states).toEqual([
            { ordered: true, sheets: 2, tags: 1, padding: '32px' },
            { ordered: true, sheets: 3, tags: 0, padding: '11px' },
            { ordered: true, sheets: 2, tags: 1, padding: '32px' },
            { ordered: true, sheets: 2, tags: 0, padding: '32px' },
        ]);
    });

    test('same-origin iframe roots share only their own document’s sheets', async ({ page }) => {
        const result = await page.evaluate(() => {
            const frame = document.body.appendChild(document.createElement('iframe')).contentDocument!;
            const root = (doc: Document) =>
                doc.body.appendChild(doc.createElement('div')).attachShadow({ mode: 'closed' });
            const main = root(document);
            const a = root(frame);
            // Hosts created in one realm can move to another before attaching their root.
            const b = frame.body.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' });
            for (const target of [main, a, b]) window.css.injectCSS({ target, strategy: 'adoptedStyleSheets' });
            const sheet = a.adoptedStyleSheets[0];
            const local = sheet instanceof frame.defaultView!.CSSStyleSheet && sheet !== main.adoptedStyleSheets[0];
            window.css.removeCSS({ target: a });
            return {
                local,
                shared: b.adoptedStyleSheets[0] === sheet,
                counts: [main, a, b].map((target) => target.adoptedStyleSheets.length),
            };
        });
        expect(result).toEqual({ local: true, shared: true, counts: [1, 0, 1] });
    });

    test('missing replaceSync triggers auto fallback and preserves existing styles on explicit failure', async ({
        page,
    }) => {
        const result = await page.evaluate(() => {
            Object.defineProperty(CSSStyleSheet.prototype, 'replaceSync', { value: undefined });
            const target = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
            window.css.injectCSS({ target, strategy: 'auto' });
            const fallback = target.querySelector('style');
            let error = '';
            try {
                window.css.injectCSS({ target, strategy: 'adoptedStyleSheets' });
            } catch (reason) {
                error = String(reason);
            }
            return {
                error,
                preserved:
                    !!fallback && fallback === target.querySelector('style') && !target.adoptedStyleSheets.length,
            };
        });
        expect(result.error).toMatch(/adoptedStyleSheets|replaceSync/);
        expect(result.preserved).toBe(true);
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
            document.body.innerHTML = `
                <div id="outside" class="sample"></div>
                <css-widget></css-widget>
                <css-widget strategy="auto"></css-widget>
                <css-widget strategy="adoptedStyleSheets"></css-widget>
            `;
        });
        const samples = page.locator('css-widget .sample');
        const strategies = () =>
            page.evaluate(() =>
                Array.from(document.querySelectorAll('css-widget'), (widget) => {
                    const root = widget.shadowRoot!;
                    return [root.querySelectorAll('style').length, root.adoptedStyleSheets.length];
                })
            );
        await expect(page.locator('#outside')).toHaveCSS('padding-left', '0px');
        await expect(samples.first()).toHaveCSS('padding-left', '11px');
        await expect(samples.nth(1)).toHaveCSS('padding-left', '11px');
        await expect(samples.last()).toHaveCSS('padding-left', '11px');
        expect(await strategies()).toEqual([
            [1, 0],
            [1, 0],
            [0, 1],
        ]);
        await page.evaluate(() => {
            window.css.removeCSS({ target: document.querySelector('css-widget')!.shadowRoot! });
        });
        await expect(samples.first()).toHaveCSS('padding-left', '0px');
        await writeFile(join(root, 'base.css'), '.sample { padding-left: 23px; }');
        await expect(samples.nth(1)).toHaveCSS('padding-left', '23px');
        await expect(samples.last()).toHaveCSS('padding-left', '23px');
        expect(await strategies()).toEqual([
            [0, 0],
            [1, 0],
            [0, 1],
        ]);
        await expect(page.locator('#outside')).toHaveCSS('padding-left', '0px');
        await expect(samples.first()).toHaveCSS('padding-left', '0px');
    } finally {
        await server.close();
        await rm(root, { recursive: true, force: true });
    }
});
