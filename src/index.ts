import {
    buildCSSInjectionCode,
    buildJsCssMap,
    clearImportedCssViteMetadataFromBundle,
    createVirtualScope,
    globalCssInjection,
    isCSSRequest,
    relativeCssInjection,
    removeLinkStyleSheets,
    resolveInjectionCode,
    VIRTUAL_MODULE_CSS_KEY,
    VIRTUAL_MODULE_SCOPE,
    warnLog,
} from './utils.js';
import type { OutputAsset, OutputChunk } from 'rolldown';
import type { Plugin, ResolvedConfig } from 'vite';
import { createRuntime } from './runtime/build.js';
import { watchStyles } from './runtime/dev.js';
import { createSheetManager } from './runtime/sheets.js';

const VIRTUAL_MODULE_ID = 'virtual:css-injected-by-js';
const RESOLVED_VIRTUAL_MODULE_ID = '\0' + VIRTUAL_MODULE_ID;

import type { DevOptions, PluginConfiguration } from './interface.js';

/**
 * Inject the CSS compiled with JS.
 *
 * @return {Plugin[]}
 */
export default function cssInjectedByJsPlugin({
    cssAssetsFilterFunction,
    dev: { enableDev, removeStyleCode, removeStyleCodeFunction } = {} as DevOptions,
    injectCode,
    injectCodeFunction,
    injectionCodeFormat,
    jsAssetsFilterFunction,
    preRenderCSSCode,
    relativeCSSInjection,
    attributes,
    styleId,
    suppressUnusedCssWarning,
    topExecutionPriority,
    useStrictCSP,
}: PluginConfiguration | undefined = {}): Plugin[] {
    let config: ResolvedConfig;

    const topExecutionPriorityFlag = typeof topExecutionPriority == 'boolean' ? topExecutionPriority : true;

    let isBuild = false;
    let isVirtualModuleUsed = false;
    let scope = createVirtualScope();

    if (styleId) {
        warnLog(
            '[vite-plugin-css-injected-by-js] The "styleId" option is deprecated and will be removed in 6.0.0, please use the "attributes" option instead with an "id" property.'
        );
    }

    const plugins: Plugin[] = [
        {
            name: 'vite-plugin-css-injected-by-js-virtual',
            configResolved(resolvedConfig) {
                isBuild = resolvedConfig.command === 'build';
            },
            resolveId(id) {
                if (id === VIRTUAL_MODULE_ID) {
                    return RESOLVED_VIRTUAL_MODULE_ID;
                }
            },
            load(id) {
                if (id === RESOLVED_VIRTUAL_MODULE_ID) {
                    isVirtualModuleUsed = true;

                    // The factory has no module dependencies and runs in the consumer's realm.
                    const incompatibleOption = Object.entries({
                        injectCode,
                        injectCodeFunction,
                        styleId,
                        useStrictCSP,
                        attributes: attributes && Object.keys(attributes).length,
                    }).find(([, value]) => value)?.[0];
                    const manager = `(${createSheetManager.toString()})(${JSON.stringify(incompatibleOption)})`;
                    const factory = `(${createRuntime.toString()})(${!isBuild}, ${manager}, ${isBuild ? 'scope' : '{}'})`;
                    const setup = isBuild
                        ? `const scope = globalThis.${VIRTUAL_MODULE_SCOPE} ??= {};
                           const runtime = scope.__VITE_CSS_RUNTIME__ ??= ${factory};
                           for (const payload of (scope.__VITE_CSS_QUEUE__ ?? []).splice(0)) runtime.register(payload);`
                        : `const runtime = ${factory};
                           const dispose = (${watchStyles.toString()})(runtime);
                           if (import.meta.hot) import.meta.hot.dispose(dispose);`;
                    return `${setup}
                        export const { injectCSS, removeCSS, getRawCSS } = runtime;
                    `;
                }
            },
        },
        {
            apply: 'build',
            enforce: 'post',
            name: 'vite-plugin-css-injected-by-js',
            config(config, env) {
                if (env.command === 'build') {
                    if (!config.build) {
                        config.build = {};
                    }

                    if (relativeCSSInjection == true) {
                        if (!config.build.cssCodeSplit) {
                            config.build.cssCodeSplit = true;
                            warnLog(
                                `[vite-plugin-css-injected-by-js] Override of 'build.cssCodeSplit' option to true, it must be true when 'relativeCSSInjection' is enabled.`
                            );
                        }
                    }
                }
            },
            configResolved(_config) {
                config = _config;
            },
            renderStart() {
                scope = createVirtualScope();
            },
            renderChunk(code, chunk) {
                if (isVirtualModuleUsed) scope.record(code, chunk);
            },
            augmentChunkHash() {
                if (isVirtualModuleUsed) return scope.key();
            },
            async generateBundle(opts, bundle) {
                if (config.build.ssr && !isVirtualModuleUsed) {
                    return;
                }

                const buildCssCode = async (cssToInject: string) => {
                    const styleAttributes = styleId ? { id: styleId, ...attributes } : attributes;
                    if (isVirtualModuleUsed && !injectCode && !injectCodeFunction) {
                        // Resolve attribute factories once per payload, just like defaultInjectCode.
                        const resolved = Object.entries(styleAttributes ?? {}).map(([name, value]) => [
                            name,
                            typeof value === 'function' ? value() : value,
                        ]);
                        return {
                            code: '',
                            style: {
                                attributes: resolved.length ? Object.fromEntries(resolved) : undefined,
                                strict: useStrictCSP,
                            },
                        };
                    }
                    return buildCSSInjectionCode({
                        buildOptions: config.build,
                        cssToInject,
                        cssCodeReference: isVirtualModuleUsed ? VIRTUAL_MODULE_CSS_KEY : undefined,
                        injectCode,
                        injectCodeFunction,
                        injectionCodeFormat,
                        attributes: styleAttributes,
                        useStrictCSP,
                    });
                };

                const cssAssetsFilter = (asset: OutputAsset): boolean => {
                    return typeof cssAssetsFilterFunction == 'function' ? cssAssetsFilterFunction(asset) : true;
                };

                const cssAssets = Object.keys(bundle).filter(
                    (i) =>
                        bundle[i].type == 'asset' &&
                        bundle[i].fileName.endsWith('.css') &&
                        cssAssetsFilter(bundle[i] as OutputAsset)
                );

                let unusedCssAssets: string[] = [];
                if (relativeCSSInjection) {
                    const chunksWithCss = buildJsCssMap(bundle, jsAssetsFilterFunction);
                    await relativeCssInjection(
                        bundle,
                        chunksWithCss,
                        buildCssCode,
                        topExecutionPriorityFlag,
                        config.build,
                        isVirtualModuleUsed,
                        preRenderCSSCode
                    );

                    const consumedCssAssets = Object.values(chunksWithCss).flat();
                    unusedCssAssets = cssAssets.filter((cssAsset) => !consumedCssAssets.includes(cssAsset));
                    if (!suppressUnusedCssWarning) {
                        // With all used CSS assets now being removed from the bundle, navigate any that have not been linked and output
                        const unusedCssAssetsString = unusedCssAssets.join(',');
                        unusedCssAssetsString.length > 0 &&
                            warnLog(
                                `[vite-plugin-css-injected-by-js] Some CSS assets were not included in any known JS: ${unusedCssAssetsString}`
                            );
                    }
                } else {
                    const allCssAssets = Object.keys(bundle).filter(
                        (i) => bundle[i].type == 'asset' && bundle[i].fileName.endsWith('.css')
                    );

                    unusedCssAssets = allCssAssets.filter((cssAsset) => !cssAssets.includes(cssAsset));

                    await globalCssInjection(
                        bundle,
                        cssAssets,
                        buildCssCode,
                        jsAssetsFilterFunction,
                        topExecutionPriorityFlag,
                        config.build,
                        isVirtualModuleUsed,
                        preRenderCSSCode
                    );
                }

                if (isVirtualModuleUsed) {
                    const scoped = Object.values(bundle).filter(
                        (file): file is OutputChunk => file.type === 'chunk' && file.code.includes(VIRTUAL_MODULE_SCOPE)
                    );
                    // A standalone library can have a fixed CSS filename. Include its
                    // final payload, since there is no other chunk to coordinate with.
                    if (scoped.length === 1) {
                        scope = createVirtualScope();
                        scope.record(scoped[0].code, scoped[0]);
                    }
                    const key = scope.key();
                    for (const file of scoped) {
                        file.code = file.code.replaceAll(`globalThis.${VIRTUAL_MODULE_SCOPE}`, `globalThis.${key}`);
                    }
                }
                clearImportedCssViteMetadataFromBundle(bundle, unusedCssAssets);

                const htmlFiles = Object.keys(bundle).filter((i) => i.endsWith('.html'));
                for (const name of htmlFiles) {
                    const htmlChunk = bundle[name] as OutputAsset;
                    let replacedHtml =
                        htmlChunk.source instanceof Uint8Array
                            ? new TextDecoder().decode(htmlChunk.source)
                            : `${htmlChunk.source}`;

                    cssAssets.forEach(function replaceLinkedStylesheetsHtml(cssName) {
                        if (!unusedCssAssets.includes(cssName)) {
                            replacedHtml = removeLinkStyleSheets(replacedHtml, cssName);
                            htmlChunk.source = replacedHtml;
                        }
                    });
                }
            },
        },
    ];

    if (enableDev) {
        warnLog(
            '[vite-plugin-css-injected-by-js] Experimental dev mode activated! Please, for any error open a issue.'
        );

        plugins.push({
            name: 'vite-plugin-css-injected-by-js-dev',
            apply: 'serve',
            enforce: 'post',
            transform(src, id) {
                if (isCSSRequest(id)) {
                    const defaultRemoveStyleCode = (devId: string) => `{
                        (function removeStyleInjected() {
                            const elementsToRemove = document.querySelectorAll("style[data-vite-dev-id='${devId}']");
                            elementsToRemove.forEach(element => {
                                element.remove();
                            });
                        })()
                    }`;

                    let removeStyleFunction: (id: string) => string = removeStyleCode || defaultRemoveStyleCode;
                    if (removeStyleCodeFunction) {
                        removeStyleFunction = (id) => `(${removeStyleCodeFunction})("${id}")`;
                    }

                    // removeStyleFunction is called before since the function that inject the CSS doesn't handle the update case required in dev mode.
                    let injectionCode = src.replace(
                        '__vite__updateStyle(__vite__id, __vite__css)',
                        ';\n' +
                            removeStyleFunction(id) +
                            ';\n' +
                            resolveInjectionCode('__vite__css', injectCode, injectCodeFunction, {
                                attributes: { type: 'text/css', ['data-vite-dev-id']: id },
                            })
                    );

                    injectionCode = injectionCode.replace('__vite__removeStyle(__vite__id)', removeStyleFunction(id));

                    return {
                        code: injectionCode,
                        map: null,
                    };
                }
            },
        });
    }

    return plugins;
}
