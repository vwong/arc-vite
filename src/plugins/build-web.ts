import type * as estree from "estree";
import { promises as fs } from "fs";
import path from "path";
import type { Plugin, Rolldown } from "vite";

import { isAssetFile, isGlobalCSSFile } from "../utils/file-types";
import { decodeFileName, encodeFileName } from "../utils/filename-encoding";
import { compareFlaggedObject, type FlagSet, hasFlags } from "../utils/flags";
import { indexToId } from "../utils/index-to-id";
import {
  type DocManifest,
  generateHTML,
  generatManifest,
} from "../utils/manifest";
import { getMatches, type Matches } from "../utils/matches";
import type { InternalPluginOptions } from "../utils/options";
import { prepareArcEntryHTML } from "../utils/prepare-arc-entry-html";
import { stripEntryScript } from "../utils/strip-entry-script";

interface ProxyMeta {
  resolved: Rolldown.ResolvedId;
  matches: Matches;
}

const arcPrefix = "\0arc-";
const arcJsSuffix = ".mjs";
const arcInitPrefix = `${arcPrefix}init:`;
const arcProxyPrefix = `${arcPrefix}proxy:`;
const arcChunkFileNameReg = /(.+)\.arc(?:\.(.+))?\.html$/;
export function pluginBuildWeb({
  runtimeId,
  flagSets,
  store,
}: InternalPluginOptions): Plugin[] {
  const apply: Plugin["apply"] = (config, { command }) =>
    command === "build" && !config.build?.ssr;
  let globalIds = new Map<string, string>();
  let metaForProxy = new Map<string, ProxyMeta>();
  let adaptiveImporters = new Map<string, Map<string, string>>();
  let bindingsByAdaptiveId = new Map<string, Set<string> | true>();
  let metaForAdaptiveChunk = new Map<
    string,
    {
      entryId: string;
      adaptiveImports: Map<string, string>;
    }
  >();
  let entryIds = new Set<string>();
  let pendingEntryIds = new Map<string, Set<string>>(); // HTML entry ID -> set of direct JS child IDs
  let outstandingProxies = 0;
  let proxyModuleId = 0;
  let initModuleId = 0;
  let basePath = "/";
  let resolveAssetURL: (fileName: string, from: string) => string = (
    fileName: string,
  ) => basePath + fileName;
  return [
    {
      name: "arc-vite:build-web",
      enforce: "pre",
      apply,
      api: {
        getMarkoAssetCodeForEntry(_id: string) {},
      },
      configResolved(config) {
        basePath = config.base;
        const { renderBuiltUrl: originalRenderBuiltURL } = config.experimental;
        if (originalRenderBuiltURL) {
          resolveAssetURL = (fileName, from) => {
            const url = originalRenderBuiltURL(fileName, {
              ssr: false,
              type: "asset",
              hostId: from,
              hostType: "html",
            });
            if (typeof url !== "string") {
              throw new Error(
                `renderBuiltURL must return a string for html assets`,
              );
            }

            return url;
          };
        }
      },
      closeBundle() {
        proxyModuleId = initModuleId = 0;
        outstandingProxies = 0;
        globalIds = new Map();
        entryIds = new Set();
        pendingEntryIds = new Map();
        adaptiveImporters = new Map();
        bindingsByAdaptiveId = new Map();
        metaForAdaptiveChunk = new Map();
        metaForProxy = new Map();
      },
      async resolveId(source, importer, options) {
        if (importer) {
          if (isArcId(source)) {
            return source;
          }

          if (isArcId(importer)) {
            return source;
          }

          const resolved = await this.resolve(source, importer, {
            ...options,
            skipSelf: true,
          });

          if (resolved && !resolved.external) {
            // If this module is a script imported by an HTML entry,
            // mark it for scanning in moduleParsed.
            if (entryIds.has(importer)) {
              const existing = pendingEntryIds.get(importer);
              if (existing) {
                existing.add(resolved.id);
              } else {
                pendingEntryIds.set(importer, new Set([resolved.id]));
              }
            }

            const { id } = resolved;
            const matches = getMatches(id, flagSets);
            if (matches) {
              const adaptiveImportsForImporter =
                adaptiveImporters.get(importer);
              if (adaptiveImportsForImporter) {
                adaptiveImportsForImporter.set(source, id);
              } else {
                adaptiveImporters.set(importer, new Map([[source, id]]));
              }

              const proxyId = nextProxyId();
              metaForProxy.set(proxyId, { resolved, matches });
              outstandingProxies++;
              return proxyId;
            }
          }

          return resolved;
        } else if (metaForAdaptiveChunk.has(source)) {
          return source;
        } else if (options.isEntry && !isArcId(source)) {
          const resolved = await this.resolve(source, importer, {
            ...options,
            skipSelf: true,
          });

          if (resolved) {
            entryIds.add(resolved.id);
          }

          return resolved;
        }

        return null;
      },
      moduleParsed(moduleInfo) {
        // In Rolldown (Vite 8), this.load() deadlocks when called from
        // resolveId/transform hooks. We defer scanning to moduleParsed.
        // Track outstanding proxy modules; when all are parsed, the full
        // module graph for entries is available via getModuleInfo.
        if (isArcProxyId(moduleInfo.id)) {
          outstandingProxies--;
        }

        // Wait until all proxy modules are parsed. If no proxies have been
        // created yet, wait — they may still be coming as modules are resolved.
        // We only proceed when proxies have been created AND all are parsed.
        //
        // The outstandingProxies counter relies on the invariant that by the
        // time moduleParsed fires for a proxy, all resolveId calls for modules
        // that are siblings in the import graph have already been issued. This
        // holds under Rolldown's parallel-but-breadth-first module processing.
        // Scanning is deferred until outstandingProxies reaches zero, at which
        // point all proxies reachable from the current build graph are known.
        if (
          !pendingEntryIds.size ||
          outstandingProxies !== 0 ||
          !metaForProxy.size
        )
          return;

        for (const [htmlEntryId, directChildIds] of pendingEntryIds) {
          const entryId = htmlEntryId;

          // BFS from ALL direct children of this entry to find reachable
          // proxies. Using multiple starting points handles cases where plugin
          // resolution pipelines (e.g. @marko/vite) cause resolveId to be
          // called with intermediate IDs before the final resolved ID — only
          // the final resolved ID has the full import graph, so we need to
          // start from all candidates and take the union.
          const entryProxies = new Map<string, ProxyMeta>();
          const seen = new Set<string>();
          const queue = [...directChildIds];
          while (queue.length) {
            const modId = queue.shift()!;
            if (seen.has(modId)) continue;
            seen.add(modId);
            if (isArcProxyId(modId)) {
              const proxyMeta = metaForProxy.get(modId);
              if (proxyMeta) {
                entryProxies.set(modId, proxyMeta);
                // The proxy's generated code doesn't import the resolved
                // module, but the proxy load hook calls this.load(resolved)
                // which causes the resolved module (and its imports) to enter
                // the graph. Traverse it to find any nested proxies.
                if (!seen.has(proxyMeta.resolved.id)) {
                  queue.push(proxyMeta.resolved.id);
                }
              }
              continue;
            }
            const info = this.getModuleInfo(modId);
            if (info) {
              for (const importedId of info.importedIds) {
                if (!seen.has(importedId)) queue.push(importedId);
              }
              for (const importedId of info.dynamicallyImportedIds) {
                if (!seen.has(importedId)) queue.push(importedId);
              }
            }
          }

          const flagSetChunkIds = flagSets.map((flagSet) => {
            const resolvedAdaptiveImports = new Map<string, string>();

            for (const [, { matches, resolved }] of entryProxies) {
              let adaptedImport: string;
              for (const { flags, value } of matches.alternates) {
                if (hasFlags(flagSet, flags)) {
                  adaptedImport = value;
                  break;
                }
              }

              adaptedImport ||= matches.default;
              resolvedAdaptiveImports.set(resolved.id, adaptedImport);
            }

            const chunkId = `${entryId.replace(/\.[^.]+$/, "")}.arc${
              flagSet.length ? `.${flagSet.join(".")}` : ""
            }.html`;

            metaForAdaptiveChunk.set(chunkId, {
              entryId,
              adaptiveImports: resolvedAdaptiveImports,
            });
            return chunkId;
          });

          for (const [importer, resolvedAdaptiveImports] of adaptiveImporters) {
            const importerInfo = this.getModuleInfo(importer);
            if (!importerInfo?.code) continue;
            const ast = this.parse(
              importerInfo.code,
            ) as unknown as estree.Program;

            for (const child of ast.body) {
              if (child.type === "ImportDeclaration") {
                const adaptiveId = resolvedAdaptiveImports.get(
                  child.source.value as string,
                );
                if (!adaptiveId) continue;

                let bindings = bindingsByAdaptiveId.get(adaptiveId);
                if (bindings === true) continue;

                for (const specifier of child.specifiers) {
                  switch (specifier.type) {
                    case "ImportNamespaceSpecifier":
                      bindingsByAdaptiveId.set(adaptiveId, true);
                      continue;
                    case "ImportDefaultSpecifier":
                      if (bindings) {
                        bindings.add("default");
                      } else {
                        bindings = new Set(["default"]);
                        bindingsByAdaptiveId.set(adaptiveId, bindings);
                      }
                      break;
                    case "ImportSpecifier": {
                      const name =
                        specifier.imported.type === "Identifier"
                          ? specifier.imported.name
                          : (specifier.imported.value as string);
                      if (bindings) {
                        bindings.add(name);
                      } else {
                        bindings = new Set([name]);
                        bindingsByAdaptiveId.set(adaptiveId, bindings);
                      }
                      break;
                    }
                  }
                }
              }
            }
          }

          for (const chunkId of flagSetChunkIds) {
            this.emitFile({
              type: "chunk",
              id: chunkId,
            });
          }
        }

        pendingEntryIds.clear();
      },

      async load(id) {
        const adaptiveChunkMeta = metaForAdaptiveChunk.get(id);

        if (adaptiveChunkMeta) {
          let code = "";
          const adaptiveImports = [...adaptiveChunkMeta.adaptiveImports];
          for (let i = adaptiveImports.length; i--; ) {
            const [adaptiveImport, adaptedImport] = adaptiveImports[i];
            code += `import ${JSON.stringify(
              encodeArcInitId(adaptiveImport, adaptedImport),
            )};\n`;
          }

          code = generateHTML(code);

          return {
            code,
            moduleSideEffects: "no-treeshake",
          };
        } else if (isArcProxyId(id)) {
          const { resolved } = metaForProxy.get(id)!;
          let code = "";

          if (isGlobalCSSFile(resolved.id)) {
            return { code: "" };
          }

          let hasNamedExports = false;
          let hasDefaultExport = false;
          let exportNames: string[] | undefined;

          if (isAssetFile(resolved.id)) {
            hasDefaultExport = true;
          } else {
            let info = this.getModuleInfo(resolved.id);
            if (info?.code == null) {
              info = await this.load(resolved);
            }

            if (info?.exports) {
              hasDefaultExport = info.exports.includes("default");
              hasNamedExports =
                info.exports.length >= (hasDefaultExport ? 2 : 1);
              exportNames = info.exports;
            }
          }

          if (hasNamedExports || hasDefaultExport) {
            const arcId = getArcId(resolved.id);
            if (hasNamedExports) {
              code += `const ${arcId} = ${runtimeId}.${arcId};\n`;

              if (exportNames) {
                for (const name of exportNames) {
                  if (name === "default") continue;
                  code += `export const ${name} = ${arcId}[${JSON.stringify(name)}];\n`;
                }
              }

              if (hasDefaultExport) {
                code += `export default ${arcId}.default;\n`;
              }
            } else {
              code += `export default ${runtimeId}.${arcId}.default;\n`;
            }
          } else {
            code = "export {};\n";
          }

          return {
            code,
            moduleSideEffects: false,
          };
        } else if (isArcInitId(id)) {
          const [adaptiveImport, adaptedImport] = decodeArcInitId(id);
          const bindings = bindingsByAdaptiveId.get(adaptiveImport);
          if (!bindings || isGlobalCSSFile(adaptiveImport)) {
            return {
              code: `import ${JSON.stringify(adaptedImport)};\n`,
              moduleSideEffects: "no-treeshake",
            };
          }

          const arcId = getArcId(adaptiveImport);
          return {
            code: `import * as _${arcId} from ${JSON.stringify(
              adaptedImport,
            )}\n${runtimeId}.${arcId}=${
              bindings === true
                ? `_${arcId}`
                : `{${Array.from(
                    bindings,
                    (binding) =>
                      `${JSON.stringify(binding)}:_${arcId}[${JSON.stringify(
                        binding,
                      )}]`,
                  ).join(",")}}`
            };\n`,
            moduleSideEffects: "no-treeshake",
          };
        }

        return null;
      },
      transformIndexHtml(html, { chunk, bundle }) {
        if (!bundle) return;
        const moduleId = chunk?.facadeModuleId;
        if (!moduleId) return;
        const adaptiveChunkMeta = metaForAdaptiveChunk.get(moduleId);

        if (adaptiveChunkMeta) {
          const { entryId } = adaptiveChunkMeta;
          for (const curFile in bundle) {
            const curChunk = bundle[curFile];
            if (
              curChunk.type === "chunk" &&
              curChunk.isEntry &&
              curChunk.facadeModuleId === entryId
            ) {
              return prepareArcEntryHTML(
                runtimeId,
                html,
                (fileName: string) => resolveAssetURL(fileName, entryId),
                curChunk,
                chunk,
              );
            }
          }

          return;
        }

        return stripEntryScript(
          resolveAssetURL(chunk.fileName, moduleId),
          html,
        );
      },
    },
    {
      name: "arc-vite:build-web:post",
      enforce: "post",
      apply,
      async generateBundle(_, bundle, isWrite) {
        if (!isWrite) {
          this.error(
            "arc-vite: generateBundle cannot be called with isWrite=false",
          );
        }

        const { serverEntryFiles } = await store.read().catch((): never => {
          this.error(
            "arc-vite: failed to read manifest code. This likely means that the server bundle was not created before browser bundle.",
          );
        });

        const flaggedManifestByEntry = new Map<
          string,
          {
            flags: FlagSet;
            manifest: DocManifest;
          }[]
        >();

        for (const fileName in bundle) {
          const chunk = bundle[fileName];
          if (chunk.type === "asset") {
            const arcHTMLChunkMatch = arcChunkFileNameReg.exec(chunk.fileName);
            if (!arcHTMLChunkMatch) continue;
            delete bundle[fileName];
            const [, entryName, flagSetStr] = arcHTMLChunkMatch;
            const flaggedManifest = {
              flags: (flagSetStr ? flagSetStr.split(".") : []) as FlagSet,
              manifest: generatManifest(basePath, chunk.source.toString()),
            };
            const flaggedAssetsForEntry = flaggedManifestByEntry.get(entryName);
            if (flaggedAssetsForEntry) {
              flaggedAssetsForEntry.push(flaggedManifest);
              flaggedManifestByEntry.set(entryName, flaggedAssetsForEntry);
            } else {
              flaggedManifestByEntry.set(entryName, [flaggedManifest]);
            }
          }
        }

        let manifestCode = `;function __ARC_ASSETS__(entry) {const f = __ARC_FLAGS__() || {};switch(entry) {`;
        for (const [
          entryName,
          flaggedAssetsForEntry,
        ] of flaggedManifestByEntry) {
          const defaultFlaggedAssets = flaggedAssetsForEntry
            .sort(compareFlaggedObject)
            .pop()!;
          let matchCodeSep = "";

          manifestCode += `case ${JSON.stringify(entryName)}:return `;
          for (const { flags, manifest } of flaggedAssetsForEntry) {
            manifestCode +=
              matchCodeSep +
              flags.map((flag) => `f.${flag}`).join("&&") +
              "?" +
              JSON.stringify(manifest);
            matchCodeSep = ":";
          }

          manifestCode += `:${JSON.stringify(defaultFlaggedAssets.manifest)};`;
        }

        manifestCode += `}return {"head": ["<script>console.error('Unable to load adaptive arc files, unknown entry was provided when asking for assets.')</script>"]}};\n`;

        await Promise.all(
          serverEntryFiles.map((file) => fs.appendFile(file, manifestCode)),
        );
      },
    },
  ];

  function nextProxyId() {
    return arcProxyPrefix + (proxyModuleId++).toString(36) + arcJsSuffix;
  }

  function encodeArcInitId(adaptiveImport: string, adaptedImport: string) {
    return `${arcInitPrefix + (initModuleId++).toString(36)}:${
      (adaptiveImport === adaptedImport
        ? encodeFileName(adaptiveImport)
        : `${encodeFileName(adaptiveImport)},${encodeFileName(
            adaptedImport[0] === "\0" || adaptiveImport[0] === "\0"
              ? adaptedImport
              : path.relative(path.dirname(adaptiveImport), adaptedImport),
          )}`) + arcJsSuffix
    }`;
  }

  function getArcId(source: string) {
    let id = globalIds.get(source);
    if (id === undefined) {
      id = indexToId(globalIds.size);
      globalIds.set(source, id);
    }

    return id;
  }
}

function isArcId(id: string) {
  return id.startsWith(arcPrefix);
}

function isArcProxyId(id: string) {
  return id.startsWith(arcProxyPrefix);
}

function isArcInitId(id: string) {
  return id.startsWith(arcInitPrefix);
}

function decodeArcInitId(id: string) {
  const prefixEnd = id.indexOf(":", arcInitPrefix.length + 1) + 1;
  const sepStart = id.indexOf(",", prefixEnd);
  if (sepStart === -1) {
    const adaptedImport = decodeFileName(
      id.slice(prefixEnd, -arcJsSuffix.length),
    );
    return [adaptedImport, adaptedImport];
  }

  const adaptiveImport = decodeFileName(id.slice(prefixEnd, sepStart));
  const relativeAdaptedImport = decodeFileName(
    id.slice(sepStart + 1, -arcJsSuffix.length),
  );
  const adaptedImport =
    relativeAdaptedImport[0] === "\0" || adaptiveImport[0] === "\0"
      ? relativeAdaptedImport
      : path.join(adaptiveImport, "..", relativeAdaptedImport);
  return [adaptiveImport, adaptedImport];
}
