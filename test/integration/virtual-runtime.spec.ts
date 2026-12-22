import { access, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import plugin from '../../src/index.js';
import type { PluginConfiguration } from '../../src/interface.js';
import { createFixtureFromTemplate } from '../fixture-utils.js';

const run = ['1', 'true'].includes(process.env.INTEGRATION ?? '');

async function library(css: string, options?: PluginConfiguration) {
    const fixture = await createFixtureFromTemplate('shadow-next');
    try {
        const entry = path.join(fixture.root, 'src/main.js');
        await writeFile(entry, "import './style.css'; export * from 'virtual:css-injected-by-js';");
        await writeFile(path.join(fixture.root, 'src/style.css'), css);
        const result = await build({
            configFile: false,
            root: fixture.root,
            logLevel: 'silent',
            plugins: plugin(options),
            build: {
                write: false,
                lib: { entry, name: 'Widget', formats: ['es'], fileName: 'widget' },
            },
        });
        const bundle = Array.isArray(result) ? result[0] : result;
        if (!('output' in bundle)) throw new Error('Expected a library build');
        const chunk = bundle.output.find((file) => file.type === 'chunk' && file.isEntry);
        if (!chunk || chunk.type !== 'chunk') throw new Error('Missing library entry');
        const url = 'data:text/javascript;base64,' + Buffer.from(chunk.code).toString('base64');
        return (await import(/* @vite-ignore */ url)) as typeof import('virtual:css-injected-by-js');
    } finally {
        await fixture.cleanup();
    }
}

describe.skipIf(!run)('compiled virtual module', () => {
    it('registers a real dynamic import with the original build and only its active roots', async () => {
        const fixture = await createFixtureFromTemplate('dynamic-import');
        try {
            const entry = path.join(fixture.root, 'src/main.js');
            await writeFile(
                entry,
                `
                import './base.css';
                export * from 'virtual:css-injected-by-js';
                export const load = () => import('./dynamic.js');
            `
            );
            await writeFile(
                path.join(fixture.root, 'src/dynamic.js'),
                "import './dynamic.css'; export const loaded = true;"
            );
            await writeFile(path.join(fixture.root, 'src/dynamic.css'), '.loaded { color: green }');
            await build({
                configFile: false,
                root: fixture.root,
                logLevel: 'silent',
                plugins: plugin({ relativeCSSInjection: true }),
                build: {
                    cssCodeSplit: true,
                    lib: { entry, name: 'Widget', formats: ['es'], fileName: () => 'widget.mjs' },
                    rollupOptions: { output: { chunkFileNames: '[name]-[hash].mjs' } },
                },
            });
            const url = pathToFileURL(path.join(fixture.root, 'dist/widget.mjs')).href;
            await access(new URL(url));
            // Load the emitted files through native ESM without re-transforming the chunks in Vitest.
            const api = await import(/* @vite-ignore */ `data:text/javascript,export * from "${url}"`);
            const a = document.createElement('div').attachShadow({ mode: 'open' });
            const b = document.createElement('div').attachShadow({ mode: 'open' });
            api.injectCSS({ target: a, strategy: 'auto' });
            api.injectCSS({ target: b, strategy: 'adoptedStyleSheets' });
            expect(a.adoptedStyleSheets).toHaveLength(1);
            const first = a.adoptedStyleSheets[0];
            api.removeCSS({ target: b });
            expect(api.getRawCSS()).not.toContain('.loaded');
            await api.load();
            expect(api.getRawCSS()).toContain('.loaded');
            expect(a.adoptedStyleSheets).toHaveLength(2);
            expect(a.adoptedStyleSheets[0]).toBe(first);
            expect(b.adoptedStyleSheets).toHaveLength(0);
            api.injectCSS({ target: b, strategy: 'auto' });
            expect(b.adoptedStyleSheets[1]).toBe(a.adoptedStyleSheets[1]);
            api.removeCSS();
        } finally {
            await fixture.cleanup();
        }
    });

    it('isolates two libraries and preserves the callback queue of earlier releases', async () => {
        const legacyQueue = [vi.fn()];
        vi.stubGlobal('__VITE_CSS_QUEUE__', legacyQueue);
        const target = document.createElement('div').attachShadow({ mode: 'open' });
        try {
            const a = await library('.first { color: red }');
            a.injectCSS({ target, strategy: 'adoptedStyleSheets' });
            const sheet = target.adoptedStyleSheets[0];
            expect(sheet).toBeDefined();
            const plain = await library('.other { color: green }');
            plain.injectCSS({ target });
            expect(plain.getRawCSS()).not.toContain('.first');
            expect(target.querySelector('style')?.textContent).toContain('.other');
            plain.removeCSS();
            expect(target.adoptedStyleSheets[0]).toBe(sheet);
            const b = await library('.second { color: blue }', { attributes: { id: () => 'second' } });
            b.injectCSS({ target, strategy: 'auto' });
            expect(target.querySelector('style#second')?.textContent).toContain('.second');
            expect(a.getRawCSS()).not.toContain('.second');
            expect(b.getRawCSS()).not.toContain('.first');
            b.removeCSS();
            expect(target.querySelector('style')).toBeNull();
            expect(target.adoptedStyleSheets[0]).toBe(sheet);
            a.removeCSS();
            expect(target.adoptedStyleSheets).toHaveLength(0);
            expect(legacyQueue).toHaveLength(1);
            expect(legacyQueue[0]).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
