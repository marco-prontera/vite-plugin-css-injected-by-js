import { createHash } from 'node:crypto';
import { build, Plugin } from 'vite';
import type { Payload } from './runtime/build.js';
import { warnLog, debugLog } from './utils.log.js';
import type { OutputAsset, OutputBundle, OutputChunk } from 'rolldown';
import type { BuildCSSInjectionConfiguration, CSSInjectionConfiguration, PluginConfiguration } from './interface.js';

interface InjectCodeOptions {
    useStrictCSP?: boolean;
    attributes?: { [key: string]: string | (() => string) } | undefined;
}

export type InjectCode = (cssCode: string, options: InjectCodeOptions) => string;
export type InjectCodeFunction = (cssCode: string, options: InjectCodeOptions) => void;

const cssInjectedByJsId = '\0vite/all-css';
export const VIRTUAL_MODULE_CSS_KEY = '__vite_css_injected_by_js__';

export const VIRTUAL_MODULE_SCOPE = '__VITE_CSS_SCOPE_0000000000000000__';

// The scope must participate in each chunk's filename hash. Otherwise a cached
// lazy chunk can register its styles with a previous version of the entry point.
export function createVirtualScope(): {
    record(code: string, chunk: Pick<OutputChunk, 'fileName' | 'viteMetadata'>): void;
    key(): string;
} {
    const parts = new Map<string, { digest: string; styles?: Set<string> }>();
    let key: string | undefined;
    return {
        record(code, chunk) {
            const digest = createHash('sha256').update(code).digest('hex');
            parts.set(chunk.fileName, { digest, styles: chunk.viteMetadata?.importedCss });
        },
        key() {
            if (!key) {
                const hash = createHash('sha256');
                for (const name of [...parts.keys()].sort()) {
                    const { digest, styles } = parts.get(name)!;
                    hash.update(name).update(digest);
                    for (const style of styles ?? []) hash.update(style);
                }
                key = VIRTUAL_MODULE_SCOPE.replace('0000000000000000', hash.digest('hex').slice(0, 16));
            }
            return key;
        },
    };
}

const defaultInjectCode: InjectCode = (cssCode, { useStrictCSP, attributes }) => {
    let attributesInjection = '';

    for (const attribute in attributes) {
        const attributeValue =
            typeof attributes[attribute] === 'function' ? attributes[attribute]() : attributes[attribute];
        attributesInjection += `elementStyle.setAttribute(${JSON.stringify(attribute)}, ${JSON.stringify(attributeValue)});`;
    }

    return `try{if(typeof document != 'undefined'){var elementStyle = document.createElement('style');${
        useStrictCSP ? `elementStyle.nonce = document.head.querySelector('meta[property=csp-nonce]')?.content;` : ''
    }${attributesInjection}elementStyle.appendChild(document.createTextNode(${cssCode}));document.head.appendChild(elementStyle);}}catch(e){console.error('vite-plugin-css-injected-by-js', e);}`;
};

export async function buildCSSInjectionCode({
    buildOptions,
    cssToInject,
    injectCode,
    injectCodeFunction,
    injectionCodeFormat = 'iife',
    useStrictCSP,
    attributes,
    cssCodeReference,
}: BuildCSSInjectionConfiguration): Promise<OutputChunk | null> {
    let { minify, target } = buildOptions;

    const res = await build({
        root: '',
        configFile: false,
        logLevel: 'error',
        plugins: [
            injectionCSSCodePlugin({
                cssToInject,
                injectCode,
                injectCodeFunction,
                useStrictCSP,
                attributes,
                cssCodeReference,
            }),
        ],
        build: {
            write: false,
            target,
            minify,
            assetsDir: '',
            rollupOptions: {
                input: {
                    ['all-css']: cssInjectedByJsId,
                },
                output: {
                    format: injectionCodeFormat,
                },
            },
        },
    });
    const _cssChunk = Array.isArray(res) ? res[0] : res;
    if (!('output' in _cssChunk)) return null;

    // Rolldown emits line comments referencing internal module IDs (`//#region` before 1.2,
    // `// \0vite/all-css` since). When the injection code is later collapsed to a
    // single line, these // comments swallow all subsequent code on that line,
    // producing invalid JS.  Strip them here so the output is safe to flatten.
    // Only those are matched: rolldown already drops user comments,
    // and minified CSS sits in a multi-line template literal.
    const code = _cssChunk.output[0].code.replace(/^\s*\/\/(?:#(?:region|endregion)| \\0).*$/gm, '');

    return { ..._cssChunk.output[0], code };
}

export function resolveInjectionCode(
    cssCode: string,
    injectCode: ((cssCode: string, options: InjectCodeOptions) => string) | undefined,
    injectCodeFunction: ((cssCode: string, options: InjectCodeOptions) => void) | undefined,
    { useStrictCSP, attributes }: InjectCodeOptions
): string {
    const injectionOptions = { useStrictCSP, attributes };
    if (injectCodeFunction) {
        return `(${injectCodeFunction})(${cssCode}, ${JSON.stringify(injectionOptions)})`;
    }
    const injectFunction = injectCode || defaultInjectCode;
    return injectFunction(cssCode, injectionOptions);
}

function injectionCSSCodePlugin({
    cssToInject,
    injectCode,
    injectCodeFunction,
    useStrictCSP,
    attributes,
    cssCodeReference,
}: CSSInjectionConfiguration): Plugin {
    return {
        name: 'vite:injection-css-code-plugin',
        resolveId(id: string) {
            if (id == cssInjectedByJsId) {
                return id;
            }
        },
        load(id: string) {
            if (id == cssInjectedByJsId) {
                const cssCode = cssCodeReference ?? JSON.stringify(cssToInject.trim());
                return resolveInjectionCode(cssCode, injectCode, injectCodeFunction, { useStrictCSP, attributes });
            }
        },
    };
}

export function removeLinkStyleSheets(html: string, cssFileName: string): string {
    return html.replace(/<link\b[^>]*>/gi, (linkTag) => {
        const rel = linkTag.match(/\brel\s*=\s*(["'])(.*?)\1/i)?.[2];
        const href = linkTag.match(/\bhref\s*=\s*(["'])(.*?)\1/i)?.[2];

        if (!rel || !href) return linkTag;

        const isStyleSheet = rel.split(/\s+/).some((value) => value.toLowerCase() === 'stylesheet');
        const hrefPath = href.split(/[?#]/, 1)[0];
        const matchesCss = hrefPath === cssFileName || hrefPath.endsWith(`/${cssFileName}`);

        return isStyleSheet && matchesCss ? '' : linkTag;
    });
}

export { warnLog, debugLog } from './utils.log.js';

function isJsOutputChunk(chunk: OutputAsset | OutputChunk): chunk is OutputChunk {
    return chunk.type == 'chunk' && chunk.fileName.match(/.[cm]?js(?:\?.+)?$/) != null;
}

function defaultJsAssetsFilter(chunk: OutputChunk): boolean {
    return chunk.isEntry && !chunk.fileName.includes('polyfill');
}

// The cache must be global since execution context is different every entry
const cssSourceCache: { [key: string]: string } = {};

export function extractCss(bundle: OutputBundle, cssName: string): string {
    const cssAsset = bundle[cssName] as OutputAsset;

    if (cssAsset !== undefined && cssAsset.source) {
        const cssSource = cssAsset.source;
        // We treat these as strings and coerce them implicitly to strings, explicitly handle conversion
        cssSourceCache[cssName] =
            cssSource instanceof Uint8Array ? new TextDecoder().decode(cssSource) : `${cssSource}`;
    }

    return cssSourceCache[cssName] ?? '';
}

export function concatCssAndDeleteFromBundle(bundle: OutputBundle, cssAssets: string[]): string {
    return cssAssets.reduce(function extractCssAndDeleteFromBundle(previous: string, cssName: string): string {
        const cssSource = extractCss(bundle, cssName);
        delete bundle[cssName];

        return previous + cssSource;
    }, '');
}

export function buildJsCssMap(
    bundle: OutputBundle,
    jsAssetsFilterFunction?: PluginConfiguration['jsAssetsFilterFunction']
): Record<string, string[]> {
    const chunksWithCss: Record<string, string[]> = {};

    const bundleKeys = getJsTargetBundleKeys(
        bundle,
        typeof jsAssetsFilterFunction == 'function' ? jsAssetsFilterFunction : () => true
    );
    if (bundleKeys.length === 0) {
        throw new Error(
            'Unable to locate the JavaScript asset for adding the CSS injection code. It is recommended to review your configurations.'
        );
    }

    for (const key of bundleKeys) {
        const chunk = bundle[key];
        if (chunk.type === 'asset' || !chunk.viteMetadata || chunk.viteMetadata.importedCss.size === 0) {
            continue;
        }

        const chunkStyles = chunksWithCss[key] || [];
        chunkStyles.push(...chunk.viteMetadata.importedCss.values());
        chunksWithCss[key] = chunkStyles;
    }

    return chunksWithCss;
}

export function getJsTargetBundleKeys(
    bundle: OutputBundle,
    jsAssetsFilterFunction?: PluginConfiguration['jsAssetsFilterFunction']
): string[] {
    if (typeof jsAssetsFilterFunction != 'function') {
        const jsAssets = Object.keys(bundle).filter((i) => {
            const asset = bundle[i];
            return isJsOutputChunk(asset) && defaultJsAssetsFilter(asset);
        });

        if (jsAssets.length == 0) {
            return [];
        }

        const jsTargetFileName = jsAssets[jsAssets.length - 1];
        if (jsAssets.length > 1) {
            warnLog(
                `[vite-plugin-css-injected-by-js] has identified "${jsTargetFileName}" as one of the multiple output files marked as "entry" to put the CSS injection code.` +
                    'However, if this is not the intended file to add the CSS injection code, you can use the "jsAssetsFilterFunction" parameter to specify the desired output file (read docs).'
            );
            if (process.env.VITE_CSS_INJECTED_BY_JS_DEBUG) {
                const jsAssetsStr = jsAssets.join(', ');
                debugLog(
                    `[vite-plugin-css-injected-by-js] identified js file targets: ${jsAssetsStr}. Selected "${jsTargetFileName}".\n`
                );
            }
        }

        // This should be always the root of the application
        return [jsTargetFileName];
    }

    const chunkFilter = ([_key, chunk]: [string, OutputAsset | OutputChunk]) =>
        isJsOutputChunk(chunk) && jsAssetsFilterFunction(chunk);

    return Object.entries(bundle)
        .filter(chunkFilter)
        .map(function extractAssetKeyFromBundleEntry([key]) {
            return key;
        });
}

type StyleOptions = Pick<Payload, 'attributes' | 'strict'>;
type BuiltCSS = { code: string; style?: StyleOptions };

export async function relativeCssInjection(
    bundle: OutputBundle,
    assetsWithCss: Record<string, string[]>,
    buildCssCode: (css: string) => Promise<BuiltCSS | null>,
    topExecutionPriorityFlag: boolean,
    buildOptions?: BuildCSSInjectionConfiguration['buildOptions'],
    isVirtualModuleUsed: boolean = false,
    preRenderCSSCode: (css: string) => string = (css) => css
): Promise<void> {
    for (const [jsAssetName, cssAssets] of Object.entries(assetsWithCss)) {
        process.env.VITE_CSS_INJECTED_BY_JS_DEBUG &&
            debugLog(`[vite-plugin-css-injected-by-js] Relative CSS: ${jsAssetName}: [ ${cssAssets.join(',')} ]`);
        const assetCss = preRenderCSSCode(concatCssAndDeleteFromBundle(bundle, cssAssets));
        const injection = assetCss.length > 0 ? await buildCssCode(assetCss) : null;

        // We have already filtered these chunks to be RenderedChunks
        const jsAsset = bundle[jsAssetName] as OutputChunk;
        injectAndFixMap(
            jsAsset,
            injection?.code ?? '',
            assetCss,
            buildOptions,
            topExecutionPriorityFlag,
            bundle,
            isVirtualModuleUsed,
            injection?.style
        );
    }
}

const globalCSSCodeEntryCache = new Map();
let previousFacadeModuleId = '';

export async function globalCssInjection(
    bundle: OutputBundle,
    cssAssets: string[],
    buildCssCode: (css: string) => Promise<BuiltCSS | null>,
    jsAssetsFilterFunction: PluginConfiguration['jsAssetsFilterFunction'],
    topExecutionPriorityFlag: boolean,
    buildOptions?: BuildCSSInjectionConfiguration['buildOptions'],
    isVirtualModuleUsed: boolean = false,
    preRenderCSSCode: (css: string) => string = (css) => css
): Promise<void> {
    const jsTargetBundleKeys = getJsTargetBundleKeys(bundle, jsAssetsFilterFunction);
    if (jsTargetBundleKeys.length == 0) {
        throw new Error(
            'Unable to locate the JavaScript asset for adding the CSS injection code. It is recommended to review your configurations.'
        );
    }

    process.env.VITE_CSS_INJECTED_BY_JS_DEBUG &&
        debugLog(`[vite-plugin-css-injected-by-js] Global CSS Assets: [${cssAssets.join(',')}]`);
    let allCssCode = preRenderCSSCode(concatCssAndDeleteFromBundle(bundle, cssAssets));
    let injection = allCssCode.length ? await buildCssCode(allCssCode) : null;

    for (const jsTargetKey of jsTargetBundleKeys) {
        const jsAsset = bundle[jsTargetKey] as OutputChunk;

        /**
         * Since it creates the assets once sequential builds for the same entry point
         * (for example when multiple formats of same entry point are built),
         * we need to reuse the same CSS created the first time.
         */
        if (jsAsset.facadeModuleId != null && jsAsset.isEntry && injection) {
            if (jsAsset.facadeModuleId != previousFacadeModuleId) {
                globalCSSCodeEntryCache.clear();
            }
            previousFacadeModuleId = jsAsset.facadeModuleId;
            globalCSSCodeEntryCache.set(jsAsset.facadeModuleId, { injection, allCssCode });
        }
        if (
            !injection &&
            jsAsset.isEntry &&
            jsAsset.facadeModuleId != null &&
            globalCSSCodeEntryCache.has(jsAsset.facadeModuleId)
        ) {
            ({ injection, allCssCode } = globalCSSCodeEntryCache.get(jsAsset.facadeModuleId));
        }

        process.env.VITE_CSS_INJECTED_BY_JS_DEBUG &&
            debugLog(`[vite-plugin-css-injected-by-js] Global CSS inject: ${jsAsset.fileName}`);

        injectAndFixMap(
            jsAsset,
            injection?.code ?? '',
            allCssCode,
            buildOptions,
            topExecutionPriorityFlag,
            bundle,
            isVirtualModuleUsed,
            injection?.style
        );
    }
}

export function buildOutputChunkWithCssInjectionCode(
    jsAssetCode: string,
    cssInjectionCode: string,
    topExecutionPriorityFlag: boolean
): string {
    const appCode = jsAssetCode.replace(/\/\*\s*empty css\s*\*\//g, '');
    jsAssetCode = topExecutionPriorityFlag ? '' : appCode;
    jsAssetCode += cssInjectionCode;
    jsAssetCode += !topExecutionPriorityFlag ? '' : appCode;

    return jsAssetCode;
}

export function clearImportedCssViteMetadataFromBundle(bundle: OutputBundle, unusedCssAssets: string[]): void {
    // Required to exclude removed files from manifest.json
    for (const key in bundle) {
        const chunk = bundle[key] as OutputChunk;
        if (chunk.viteMetadata && chunk.viteMetadata.importedCss.size > 0) {
            const importedCssFileNames = chunk.viteMetadata.importedCss;
            importedCssFileNames.forEach((importedCssFileName) => {
                if (!unusedCssAssets.includes(importedCssFileName) && chunk.viteMetadata) {
                    chunk.viteMetadata.importedCss = new Set();
                }
            });
        }
    }
}

export function isCSSRequest(request: string): boolean {
    const CSS_LANGS_RE = /\.(css|less|sass|scss|styl|stylus|pcss|postcss|sss)(?:$|\?)/;

    return CSS_LANGS_RE.test(request);
}
export function injectAndFixMap(
    chunk: OutputChunk,
    cssInjectionCode: string,
    rawCss: string,
    buildOptions: BuildCSSInjectionConfiguration['buildOptions'] | undefined,
    topExecutionPriority: boolean,
    bundle: OutputBundle,
    isVirtualModuleUsed: boolean = false,
    style?: StyleOptions
): void {
    chunk.code = chunk.code.replace(/\/\*\s*empty css\s*\*\//g, '');

    // Check both now, since in SSR cssInjectionCode might be empty but rawCss exists
    if (!cssInjectionCode && !rawCss) return;

    let mapObj: { mappings: string; [k: string]: unknown } | null = null;
    const mapAssetName = chunk.fileName + '.map';
    const mapAsset = bundle[mapAssetName] as OutputAsset | undefined;

    if (buildOptions?.sourcemap && mapAsset?.type === 'asset') {
        try {
            mapObj = JSON.parse(String(mapAsset.source));
        } catch (_) {}
    }

    const shiftMap = () => {
        if (mapObj && mapAsset) {
            mapObj.mappings = ';' + mapObj.mappings;
            (mapAsset as OutputAsset).source = JSON.stringify(mapObj);
        }
        if (chunk.map && typeof chunk.map.mappings === 'string') {
            chunk.map.mappings = ';' + chunk.map.mappings;
        }
    };

    if (isVirtualModuleUsed) {
        // Keep the CSS literal intact, including whitespace and dollar patterns. Each
        // chunk carries only its data and optional custom injector, never a runtime copy.
        const custom = cssInjectionCode
            ? `,inject:function(document_head,document){${cssInjectionCode.replace(/document\.head/g, 'document_head').replace(/\r?\n/g, '')}}`
            : '';
        const options = style ? JSON.stringify(style).slice(1, -1) : '';
        const payload =
            `(function(${VIRTUAL_MODULE_CSS_KEY}){` +
            `if(typeof globalThis==="undefined")return;` +
            `var scope=globalThis.${VIRTUAL_MODULE_SCOPE}=globalThis.${VIRTUAL_MODULE_SCOPE}||{};` +
            `scope.raw=(scope.raw||"")+${VIRTUAL_MODULE_CSS_KEY};` +
            `if(typeof document==="undefined")return;` +
            `var p={css:${VIRTUAL_MODULE_CSS_KEY}${options ? ',' + options : ''}${custom}};` +
            `var runtime=scope.__VITE_CSS_RUNTIME__;` +
            `if(runtime)runtime.register(p);else (scope.__VITE_CSS_QUEUE__=scope.__VITE_CSS_QUEUE__||[]).push(p);` +
            `})(${JSON.stringify(rawCss)});`;
        chunk.code = payload + '\n' + chunk.code;
        shiftMap();
    } else {
        const singleLine = cssInjectionCode.replace(/\n/g, '');

        if (topExecutionPriority) {
            chunk.code = singleLine + '\n' + chunk.code;
            shiftMap();
        } else {
            chunk.code += '\n' + singleLine;
        }
    }
}
