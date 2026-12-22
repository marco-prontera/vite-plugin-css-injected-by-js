import type { OutputChunk } from 'rolldown';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cssInjectedByJsPlugin from '../src/index.js';
import type { PluginConfiguration } from '../src/interface.js';
import { createRuntime, type Payload } from '../src/runtime/build.js';
import { watchStyles } from '../src/runtime/dev.js';
import { createSheetManager } from '../src/runtime/sheets.js';
import { injectAndFixMap, resolveInjectionCode, VIRTUAL_MODULE_CSS_KEY, VIRTUAL_MODULE_SCOPE } from '../src/utils.js';

const baseCSS = '.base { color: red; }';
const lazyCSS = '.lazy { color: blue; }';

// Evaluate the emitted module and chunk in either order, as Vite does at runtime.
let moduleId = 0;
async function loadRuntime(
    command: 'build' | 'serve' = 'build',
    options?: PluginConfiguration
): Promise<typeof import('virtual:css-injected-by-js')> {
    const plugin = cssInjectedByJsPlugin(options)[0] as unknown as {
        configResolved(config: { command: string }): void;
        resolveId(id: string): string;
        load(id: string): string;
    };
    plugin.configResolved({ command });
    let code = plugin.load(plugin.resolveId('virtual:css-injected-by-js'));
    // Istanbul's counters are module-scoped. Keep their closures during coverage runs.
    if ('__VITEST_COVERAGE__' in globalThis) {
        vi.stubGlobal('__cssFactories', { createRuntime, watchStyles, createSheetManager });
        code = code
            .replace(createRuntime.toString(), 'globalThis.__cssFactories.createRuntime')
            .replace(createSheetManager.toString(), 'globalThis.__cssFactories.createSheetManager')
            .replace(watchStyles.toString(), 'globalThis.__cssFactories.watchStyles');
    }
    if (command === 'serve') {
        // Disconnect the dev observer at the end of each test, as Vite does on disposal.
        vi.stubGlobal('__cssHot', { dispose: onTestFinished });
        code = 'import.meta.hot = globalThis.__cssHot;\n' + code;
    }
    const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${++moduleId}`;
    return import(/* @vite-ignore */ url);
}

function loadChunk(
    css: string,
    {
        injectCode,
        injectCodeFunction,
        ...style
    }: Pick<Payload, 'attributes' | 'strict'> & Pick<PluginConfiguration, 'injectCode' | 'injectCodeFunction'> = {}
) {
    const code =
        injectCode || injectCodeFunction
            ? resolveInjectionCode(VIRTUAL_MODULE_CSS_KEY, injectCode, injectCodeFunction, {})
            : '';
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
    vi.restoreAllMocks();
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

describe('constructable stylesheets', () => {
    const strategy = 'adoptedStyleSheets';

    it('defaults to style tags and only adopts in compatible shadow roots', async () => {
        const { injectCSS, removeCSS } = await loadRuntime();
        loadChunk(baseCSS);
        const root = shadow();
        injectCSS({ target: root });
        expect(styles(root)).toEqual([baseCSS]);
        expect(root.adoptedStyleSheets).toHaveLength(0);

        const target = document.createElement('div');
        expect(() => injectCSS({ strategy })).toThrow(/adoptedStyleSheets/);
        expect(() => injectCSS({ target, strategy })).toThrow(/adoptedStyleSheets/);
        expect(styles(document.head)).toEqual([]);
        expect(styles(target)).toEqual([]);
        injectCSS({ strategy: 'auto' });
        injectCSS({ target, strategy: 'auto' });
        expect(styles(document.head)).toEqual([baseCSS]);
        expect(styles(target)).toEqual([baseCSS]);
        removeCSS();
    });

    it('parses each payload once and releases its sheet after the final consumer leaves', async () => {
        const { injectCSS, removeCSS } = await loadRuntime();
        const a = shadow();
        const b = shadow();
        const external = new CSSStyleSheet();
        a.adoptedStyleSheets = [external];
        const parse = vi.spyOn(document.defaultView!.CSSStyleSheet.prototype, 'replaceSync');
        loadChunk(baseCSS);
        injectCSS({ target: a, strategy });
        injectCSS({ target: b, strategy: 'auto' });
        injectCSS({ target: a, strategy });
        loadChunk(baseCSS);
        expect(parse).toHaveBeenCalledTimes(1);
        expect(a.adoptedStyleSheets).toHaveLength(2);
        expect(b.adoptedStyleSheets).toHaveLength(1);
        const sheet = b.adoptedStyleSheets[0];
        expect(a.adoptedStyleSheets[1]).toBe(sheet);
        expect(styles(a)).toEqual([]);
        expect(styles(b)).toEqual([]);

        removeCSS({ target: a });
        removeCSS({ target: a });
        expect(a.adoptedStyleSheets).toHaveLength(1);
        expect(a.adoptedStyleSheets[0]).toBe(external);
        expect(b.adoptedStyleSheets[0]).toBe(sheet);
        injectCSS({ target: a, strategy });
        expect(a.adoptedStyleSheets[1]).toBe(sheet);
        removeCSS();
        expect(b.adoptedStyleSheets).toHaveLength(0);
        expect(a.adoptedStyleSheets[0]).toBe(external);
        injectCSS({ target: b, strategy });
        expect(b.adoptedStyleSheets[0]).not.toBe(sheet);
        expect(parse).toHaveBeenCalledTimes(2);
    });

    it('constructs sheets in the target realm and isolates removal across documents', async () => {
        const { injectCSS, removeCSS } = await loadRuntime();
        loadChunk(baseCSS);
        const root = shadow();
        const doc = document.body.appendChild(document.createElement('iframe')).contentDocument!;
        const frameRoot = doc.createElement('div').attachShadow({ mode: 'open' });
        injectCSS({ target: root, strategy });
        injectCSS({ target: frameRoot, strategy });
        const frameSheet = frameRoot.adoptedStyleSheets[0];
        expect(frameSheet).toBeInstanceOf(doc.defaultView!.CSSStyleSheet);
        expect(frameSheet).not.toBe(root.adoptedStyleSheets[0]);
        removeCSS({ target: root });
        loadChunk(lazyCSS);
        expect(root.adoptedStyleSheets).toHaveLength(0);
        expect(frameRoot.adoptedStyleSheets).toHaveLength(2);
        expect(frameRoot.adoptedStyleSheets[0]).toBe(frameSheet);
        removeCSS();
        expect(frameRoot.adoptedStyleSheets).toHaveLength(0);
    });

    it.each(['CSSStyleSheet', 'replaceSync', 'adoptedStyleSheets'])(
        'throws for explicit adoption and falls back in auto mode without %s in the target realm',
        async (missing) => {
            const { injectCSS } = await loadRuntime();
            const doc = document.body.appendChild(document.createElement('iframe')).contentDocument!;
            const target = doc.createElement('div').attachShadow({ mode: 'open' });
            const view = doc.defaultView!;
            const owner =
                missing === 'CSSStyleSheet' ? view : missing === 'replaceSync' ? view.CSSStyleSheet.prototype : target;
            Object.defineProperty(owner, missing, { value: undefined });
            loadChunk(baseCSS);
            expect(() => injectCSS({ target, strategy })).toThrow(/adoptedStyleSheets/);
            expect(styles(target)).toEqual([]);
            injectCSS({ target, strategy: 'auto' });
            expect(styles(target)).toEqual([baseCSS]);
        }
    );

    const incompatible: [string, PluginConfiguration, Parameters<typeof loadChunk>[1]][] = [
        ['attributes', { attributes: { media: 'screen' } }, { attributes: { media: 'screen' } }],
        ['styleId', { styleId: 'my-style' }, { attributes: { id: 'my-style' } }],
        ['strict CSP', { useStrictCSP: true }, { strict: true }],
    ];
    it.each(incompatible)(
        'uses style tags in auto and rejects explicit adoption with %s',
        async (_, options, payload) => {
            if (options.styleId) vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { injectCSS, removeCSS } = await loadRuntime('build', options);
            const target = shadow();
            expect(() => injectCSS({ target, strategy })).toThrow(/adoptedStyleSheets/);
            expect(target.adoptedStyleSheets).toHaveLength(0);
            expect(styles(target)).toEqual([]);
            loadChunk(baseCSS, payload);
            injectCSS({ target, strategy: 'auto' });
            expect(styles(target)).toEqual([baseCSS]);
            expect(target.adoptedStyleSheets).toHaveLength(0);
            removeCSS({ target });
            expect(styles(target)).toEqual([]);
        }
    );

    it.each(['injectCode', 'injectCodeFunction'])('retains the configured %s injector in auto mode', async (name) => {
        const options =
            name === 'injectCode'
                ? {
                      injectCode: (css: string) =>
                          `document.head.appendChild(document.createElement('style')).textContent = '/* custom */' + ${css};`,
                  }
                : {
                      injectCodeFunction: (css: string) => {
                          document.head.appendChild(document.createElement('style')).textContent = '/* custom */' + css;
                      },
                  };
        const { injectCSS, removeCSS } = await loadRuntime('build', options);
        const target = shadow();
        loadChunk(baseCSS, options);
        expect(() => injectCSS({ target, strategy })).toThrow(/adoptedStyleSheets/);
        expect(styles(target)).toEqual([]);
        injectCSS({ target, strategy: 'auto' });
        expect(styles(target)).toEqual(['/* custom */' + baseCSS]);
        removeCSS();
        expect(styles(target)).toEqual([]);
    });

    it('does not disturb third-party sheets when switching between strategies', async () => {
        const { injectCSS, removeCSS } = await loadRuntime();
        const target = shadow();
        const external = new CSSStyleSheet();
        target.adoptedStyleSheets = [external];
        loadChunk(baseCSS);
        injectCSS({ target, strategy: 'auto' });
        expect(styles(target)).toEqual([baseCSS]);
        injectCSS({ target, strategy });
        expect(styles(target)).toEqual([]);
        expect(target.adoptedStyleSheets).toHaveLength(2);
        expect(target.adoptedStyleSheets[0]).toBe(external);
        injectCSS({ target, strategy: 'styleTag' });
        expect(styles(target)).toEqual([baseCSS]);
        expect(target.adoptedStyleSheets).toHaveLength(1);
        removeCSS();
        expect(target.adoptedStyleSheets[0]).toBe(external);
    });

    it('retains the original styles if a later sheet fails during a switch', async () => {
        const { injectCSS } = await loadRuntime();
        const target = shadow();
        loadChunk(baseCSS);
        loadChunk(lazyCSS);
        injectCSS({ target });
        const first = target.firstChild;
        const proto = document.defaultView!.CSSStyleSheet.prototype;
        const native = proto.replaceSync;
        const parse = vi.spyOn(proto, 'replaceSync').mockImplementation(function (this: CSSStyleSheet, css) {
            if (css === lazyCSS) throw new Error('parse failed');
            native.call(this, css);
        });
        expect(() => injectCSS({ target, strategy })).toThrow(/adoptedStyleSheets/);
        expect(target.adoptedStyleSheets).toHaveLength(0);
        expect(target.firstChild).toBe(first);
        injectCSS({ target, strategy: 'auto' });
        expect(styles(target)).toEqual([baseCSS, lazyCSS]);
        parse.mockRestore();
        injectCSS({ target, strategy });
        expect(target.adoptedStyleSheets).toHaveLength(2);
        expect(styles(target)).toEqual([]);
    });

    it('rolls back partially inserted tags when switching away from a working sheet fails', async () => {
        const { injectCSS } = await loadRuntime();
        const target = shadow();
        loadChunk(baseCSS);
        injectCSS({ target, strategy });
        const sheet = target.adoptedStyleSheets[0];
        const loadCustom = () =>
            loadChunk(lazyCSS, {
                injectCode: () => `
                document.head.appendChild(document.createElement('style'));
                throw new Error('custom failure');
            `,
            });
        expect(loadCustom).toThrow(/adoptedStyleSheets/);
        expect(() => injectCSS({ target, strategy: 'styleTag' })).toThrow('custom failure');
        expect(styles(target)).toEqual([]);
        expect(target.adoptedStyleSheets).toHaveLength(1);
        expect(target.adoptedStyleSheets[0]).toBe(sheet);
    });

    it('keeps the previous sheet when a lazy @import fails explicitly and falls back for the entire auto target', async () => {
        const { injectCSS } = await loadRuntime();
        const explicit = shadow();
        const auto = shadow();
        const safe = '/* @import "ignored"; */ .base::before { content: "@import"; }';
        const external = '@import url("theme.css");';
        loadChunk(safe);
        injectCSS({ target: explicit, strategy });
        injectCSS({ target: auto, strategy: 'auto' });
        const original = explicit.adoptedStyleSheets[0];
        expect(auto.adoptedStyleSheets[0]).toBe(original);
        expect(() => loadChunk(external)).toThrow(/adoptedStyleSheets/);
        expect(explicit.adoptedStyleSheets).toHaveLength(1);
        expect(explicit.adoptedStyleSheets[0]).toBe(original);
        expect(auto.adoptedStyleSheets).toHaveLength(0);
        expect(styles(auto)).toEqual([safe, external]);
    });
});

it.each(['build', 'serve'] as const)('is safe without browser APIs in %s mode', async (command) => {
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('MutationObserver', undefined);
    if (command === 'build') loadChunk(baseCSS);
    const { injectCSS, removeCSS, getRawCSS } = await loadRuntime(command);
    injectCSS();
    injectCSS({ strategy: 'adoptedStyleSheets' });
    injectCSS({ strategy: 'auto' });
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
    injectCSS({ target: a, strategy: 'auto' });
    injectCSS({ target: b });
    injectCSS({ target: b });
    expect(a.adoptedStyleSheets).toHaveLength(0);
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
    await Promise.resolve();
    expect(styles(b)).toEqual([updatedCSS, lazyCSS]);
    expect(late.media).toBe('not all');
    expect(styles(a)).toEqual([]);
    injectCSS({ target: a });
    expect(styles(a)).toEqual([updatedCSS, lazyCSS]);
    late.remove();
    await Promise.resolve();
    expect(styles(a)).toEqual([updatedCSS]);
    expect(styles(b)).toEqual([updatedCSS]);
    removeCSS();
    expect(styles(a)).toEqual([]);
    expect(styles(b)).toEqual([]);
    expect(source.parentNode).toBe(document.head);
    expect(source.media).toBe('not all');
});

it('preserves sheet order and sharing when HMR replaces an earlier payload', async () => {
    document.head.innerHTML = `<style data-vite-dev-id="base">${baseCSS}</style><style data-vite-dev-id="lazy">${lazyCSS}</style>`;
    const { injectCSS, removeCSS } = await loadRuntime('serve');
    const a = shadow();
    const b = shadow();
    injectCSS({ target: a, strategy: 'adoptedStyleSheets' });
    injectCSS({ target: b, strategy: 'adoptedStyleSheets' });
    expect(styles(a)).toEqual([]);
    expect(a.adoptedStyleSheets).toHaveLength(2);
    const [base, lazy] = a.adoptedStyleSheets;
    expect(b.adoptedStyleSheets[0]).toBe(base);
    document.head.querySelector('style')!.textContent = '.base { color: green; }';
    await Promise.resolve();
    expect(a.adoptedStyleSheets[0].cssRules[0].cssText).toContain('green');
    expect(b.adoptedStyleSheets[0]).toBe(a.adoptedStyleSheets[0]);
    expect(a.adoptedStyleSheets[1]).toBe(lazy);
    removeCSS();
    expect(a.adoptedStyleSheets).toHaveLength(0);
    expect(b.adoptedStyleSheets).toHaveLength(0);
});
