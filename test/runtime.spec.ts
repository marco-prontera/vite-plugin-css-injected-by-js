import type { OutputChunk } from 'rolldown';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cssInjectedByJsPlugin from '../src/index.js';
import { createRuntime, type Payload } from '../src/runtime/build.js';
import { watchStyles } from '../src/runtime/dev.js';
import {
    injectAndFixMap,
    resolveInjectionCode,
    VIRTUAL_MODULE_CSS_KEY,
    VIRTUAL_MODULE_SCOPE,
    type InjectCode,
} from '../src/utils.js';

const baseCSS = '.base { color: red; }';
const lazyCSS = '.lazy { color: blue; }';

// Evaluate the emitted module and chunk in either order, as Vite does at runtime.
let moduleId = 0;
async function loadRuntime(command: 'build' | 'serve' = 'build'): Promise<typeof import('virtual:css-injected-by-js')> {
    const plugin = cssInjectedByJsPlugin()[0] as unknown as {
        configResolved(config: { command: string }): void;
        resolveId(id: string): string;
        load(id: string): string;
    };
    plugin.configResolved({ command });
    let code = plugin.load(plugin.resolveId('virtual:css-injected-by-js'));
    // Istanbul's counters are module-scoped. Keep their closures during coverage runs.
    if ('__VITEST_COVERAGE__' in globalThis) {
        vi.stubGlobal('__cssFactories', { createRuntime, watchStyles });
        code = code
            .replace(createRuntime.toString(), 'globalThis.__cssFactories.createRuntime')
            .replace(watchStyles.toString(), 'globalThis.__cssFactories.watchStyles');
    }
    const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${++moduleId}`;
    return import(/* @vite-ignore */ url);
}

function loadChunk(
    css: string,
    { injectCode, ...style }: Pick<Payload, 'attributes' | 'strict'> & { injectCode?: InjectCode } = {}
) {
    const code = injectCode ? resolveInjectionCode(VIRTUAL_MODULE_CSS_KEY, injectCode, undefined, {}) : '';
    const chunk = { code: '', fileName: 'chunk.js' } as OutputChunk;
    injectAndFixMap(chunk, code, css, undefined, true, {}, true, style);
    new Function(chunk.code)();
}

function shadow() {
    return document.createElement('div').attachShadow({ mode: 'closed' });
}

function styles(target: ParentNode) {
    return Array.from(target.querySelectorAll('style'), (style) => style.textContent);
}

beforeEach(() => {
    vi.stubGlobal(VIRTUAL_MODULE_SCOPE, undefined);
});

afterEach(() => {
    vi.unstubAllGlobals();
    document.head.replaceChildren();
    document.body.replaceChildren();
});

describe('virtual module in production', () => {
    it('isolates default, detached element and shadow targets across removal and reinjection', async () => {
        loadChunk(baseCSS);
        const { injectCSS, removeCSS } = await loadRuntime();
        const element = document.createElement('section');
        const root = shadow();
        injectCSS();
        injectCSS({ target: element });
        injectCSS({ target: root });
        expect(styles(document.head)).toEqual([baseCSS]);
        removeCSS({ target: document.head });
        expect(styles(document.head)).toEqual([]);
        expect(styles(element)).toEqual([baseCSS]);
        expect(styles(root)).toEqual([baseCSS]);

        removeCSS({ target: element });
        removeCSS({ target: element });
        expect(styles(element)).toEqual([]);
        expect(styles(root)).toEqual([baseCSS]);
        injectCSS({ target: element });
        expect(styles(element)).toEqual([baseCSS]);
        removeCSS();
        removeCSS();
        expect(styles(element)).toEqual([]);
        expect(styles(root)).toEqual([]);
        injectCSS({ target: root });
        expect(styles(root)).toEqual([baseCSS]);
    });

    it('does not duplicate styles or change their order relative to third-party styles', async () => {
        const { injectCSS, removeCSS } = await loadRuntime();
        loadChunk(baseCSS);
        const target = shadow();
        injectCSS({ target });
        const managed = target.querySelector('style');
        const external = target.appendChild(document.createElement('style'));
        external.textContent = baseCSS;
        injectCSS({ target });
        expect(target.childNodes).toHaveLength(2);
        expect(target.firstChild).toBe(managed);
        removeCSS({ target });
        expect(target.childNodes).toHaveLength(1);
        expect(target.firstChild).toBe(external);
    });

    it('applies new chunks only to active targets and restores all chunks on reinjection', async () => {
        const { injectCSS, removeCSS, getRawCSS } = await loadRuntime();
        const a = shadow();
        const b = shadow();
        loadChunk(baseCSS);
        injectCSS({ target: a });
        injectCSS({ target: b });
        removeCSS({ target: a });
        loadChunk(lazyCSS);
        expect(styles(a)).toEqual([]);
        expect(styles(b)).toEqual([baseCSS, lazyCSS]);
        injectCSS({ target: a });
        expect(styles(a)).toEqual([baseCSS, lazyCSS]);
        removeCSS();
        loadChunk('.last {}');
        expect(styles(a)).toEqual([]);
        expect(styles(b)).toEqual([]);
        expect(getRawCSS()).toBe(baseCSS + lazyCSS + '.last {}');
    });

    it('uses the nonce of the target document and keeps configured style attributes', async () => {
        const { injectCSS, removeCSS } = await loadRuntime();
        const frame = document.body.appendChild(document.createElement('iframe'));
        const doc = frame.contentDocument!;
        doc.head.innerHTML = '<meta property="csp-nonce" content="frame-nonce">';
        const target = doc.createElement('div').attachShadow({ mode: 'open' });
        loadChunk(baseCSS, { strict: true, attributes: { id: 'my-style', media: 'screen' } });
        injectCSS({ target });
        const style = target.querySelector<HTMLStyleElement>('style#my-style');
        expect(style?.ownerDocument).toBe(doc);
        expect(style?.nonce).toBe('frame-nonce');
        expect(style?.media).toBe('screen');
        removeCSS({ target });
        expect(styles(target)).toEqual([]);
    });

    it('tracks only styles and stylesheet links inserted synchronously by custom code into the target', async () => {
        const { injectCSS, removeCSS } = await loadRuntime();
        const target = document.body.appendChild(document.createElement('div'));
        const external = target.appendChild(document.createElement('style'));
        const externalLink = target.appendChild(document.createElement('link'));
        externalLink.rel = 'stylesheet';
        loadChunk(baseCSS, {
            injectCode: (css) => `
                const style = document.createElement('style');
                style.textContent = ${css};
                const link = document.createElement('link');
                link.rel = 'stylesheet';
                const icon = document.createElement('link');
                icon.rel = 'icon';
                document.head.append(style, link, icon, document.createElement('span'));
                document.head.appendChild(document.head.firstElementChild);
                document.body.appendChild(document.createElement('style'));
            `,
        });
        injectCSS({ target });
        expect(target.querySelectorAll('style, link[rel="stylesheet"]')).toHaveLength(4);
        removeCSS({ target });
        expect(target.querySelectorAll('style, link[rel="stylesheet"]')).toHaveLength(2);
        expect(target.querySelector('style')).toBe(external);
        expect(target.querySelector('link[rel="stylesheet"]')).toBe(externalLink);
        expect(target.querySelector('link[rel="icon"]')).not.toBeNull();
        expect(target.querySelector('span')).not.toBeNull();
        expect(document.body.querySelector(':scope > style')).not.toBeNull();
    });

    it('rolls back a failed initial injection and stops tracking the target', async () => {
        const { injectCSS } = await loadRuntime();
        const target = shadow();
        loadChunk(baseCSS);
        loadChunk(lazyCSS, {
            injectCode: () => `
                document.head.appendChild(document.createElement('style'));
                throw new Error('injection failed');
            `,
        });
        expect(() => injectCSS({ target })).toThrow('injection failed');
        expect(styles(target)).toEqual([]);
        loadChunk('.next {}');
        expect(styles(target)).toEqual([]);
    });
});

it.each(['build', 'serve'] as const)('is safe without browser APIs in %s mode', async (command) => {
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('MutationObserver', undefined);
    if (command === 'build') loadChunk(baseCSS);
    const { injectCSS, removeCSS, getRawCSS } = await loadRuntime(command);
    injectCSS();
    removeCSS();
    expect(getRawCSS()).toBe(command === 'build' ? baseCSS : '');
});

it('keeps Vite styles in the head and mirrors HMR and late loads only to active targets', async () => {
    function addStyle(id: string, css: string) {
        const style = document.createElement('style');
        style.setAttribute('data-vite-dev-id', id);
        style.textContent = css;
        return document.head.appendChild(style);
    }

    const source = addStyle('/base.css', baseCSS);
    const { injectCSS, removeCSS } = await loadRuntime('serve');
    const a = shadow();
    const b = shadow();
    injectCSS({ target: a });
    injectCSS({ target: b });
    injectCSS({ target: b });
    expect(styles(a)).toEqual([baseCSS]);
    expect(styles(b)).toEqual([baseCSS]);
    expect(source.parentNode).toBe(document.head);
    expect(source.media).toBe('not all');
    injectCSS();
    expect(source.media).not.toBe('not all');
    removeCSS({ target: document.head });
    expect(source.media).toBe('not all');
    removeCSS({ target: a });
    const updatedCSS = '.base { color: green; }';
    source.textContent = updatedCSS;
    const late = addStyle('/lazy.css', lazyCSS);
    await vi.waitFor(() => expect(styles(b)).toEqual([updatedCSS, lazyCSS]));
    expect(late.media).toBe('not all');
    expect(styles(a)).toEqual([]);
    injectCSS({ target: a });
    expect(styles(a)).toEqual([updatedCSS, lazyCSS]);
    late.remove();
    await vi.waitFor(() => expect(styles(a)).toEqual([updatedCSS]));
    expect(styles(b)).toEqual([updatedCSS]);
    removeCSS();
    expect(styles(a)).toEqual([]);
    expect(styles(b)).toEqual([]);
    expect(source.parentNode).toBe(document.head);
    expect(source.media).toBe('not all');
});
