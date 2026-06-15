import { createRequire } from "module";
import path from "path";
import type { Plugin } from "vite";

import { type FlagSet, hasFlags } from "../utils/flags";
import { getMatches } from "../utils/matches";
import type { InternalPluginOptions } from "../utils/options";

// TODO: support forced flagset for build plugins

export function pluginServe({
  flagSets,
  forceFlagSet,
}: InternalPluginOptions): Plugin {
  const flagSet = forceFlagSet?.length ? forceFlagSet : undefined;
  return {
    name: "arc-vite:serve",
    enforce: "pre",
    apply(_, { command }) {
      return command === "serve";
    },
    api: {
      getMarkoAssetCodeForEntry(_id: string) {},
    },
    async config(config) {
      // Stub getAssets for dev mode which does not use it.
      Object.assign(createRequire(import.meta.url)("arc-server"), {
        getAssets() {
          return {};
        },
      });

      if (!flagSet) return;

      config.cacheDir = path.resolve(
        `node_modules/.vite/arc/${flagSet.join(".")}`,
      );
      config.optimizeDeps ??= {};
      config.optimizeDeps.rolldownOptions ??= {};
      config.optimizeDeps.rolldownOptions.plugins ??= [];
      (config.optimizeDeps.rolldownOptions.plugins as Plugin[]).unshift({
        name: "arc-vite:serve:deps",
        load(id: string) {
          const adaptedImport = getAdaptedMatch(id, flagSets, flagSet!);
          if (adaptedImport) {
            return `export * from ${JSON.stringify(adaptedImport)};\nexport { default } from ${JSON.stringify(adaptedImport)};\n`;
          }
        },
      });
    },
    async resolveId(source, importer, options) {
      if (importer && flagSet) {
        const resolved = await this.resolve(source, importer, {
          ...options,
          skipSelf: true,
        });
        if (resolved) {
          return getAdaptedMatch(resolved.id, flagSets, flagSet) || resolved;
        }
      }

      return null;
    },
  };
}

function getAdaptedMatch(id: string, flagSets: FlagSet[], flagSet: FlagSet) {
  // Virtual module IDs (prefixed with \0) and other non-absolute IDs don't
  // have file-system paths, so they can't have adaptive file-based variants.
  if (path.isAbsolute(id)) {
    const matches = getMatches(id, flagSets);
    if (matches) {
      let adaptedImport: string;

      for (const { flags, value } of matches.alternates) {
        if (hasFlags(flagSet, flags)) {
          adaptedImport = value;
          break;
        }
      }

      adaptedImport ||= matches.default;

      if (adaptedImport !== id) {
        return adaptedImport;
      }
    }
  }
}
