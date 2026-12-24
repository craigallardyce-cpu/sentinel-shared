/**
 * Carrying pre-registry values up to the layer they belong to.
 *
 * The device store reads a setting's old `localStorage` key when the namespaced
 * one is absent, which makes adopting the registry free — but only for settings
 * that declare a `device` scope, because a store is never consulted for a scope
 * its setting does not declare. Everything held at `account` or `vessel` has its
 * old value sitting in `localStorage` where nothing will ever read it.
 *
 * That is most of what OceanSentinel keeps: the VHF retention policy, the log
 * book's interval and its field list, the transcription model, the boat's name,
 * MMSI and type. Adopting without this step would resolve all of them to their
 * defaults — which, since almost nothing has one, means losing them.
 *
 * Run once per device, and record that it ran.
 */

import { defaultFor } from './registry.js';
import type { AnySpec, Registry } from './registry.js';
import { DEFAULT_PREFIX } from './deviceStore.js';
import type { StorageLike } from './deviceStore.js';
import type { SettingsStore } from './store.js';
import type { AppName, PlatformContext, Scope } from './types.js';

export interface MigrateLegacyOptions<D extends Record<string, AnySpec>> {
  registry: Registry<D>;
  settings: SettingsStore<D>;
  /** Whose legacy key names to look for. */
  app: AppName;
  /** Where the old flat keys live. */
  storage: StorageLike;
  /** Scopes that actually have a store attached, narrowest last. */
  writableScopes: readonly Scope[];
  platform?: PlatformContext;
  /** Namespace the device store writes under. Must match its store. */
  devicePrefix?: string;
  /** Marks the migration done. Change it only to deliberately re-run. */
  markerKey?: string;
  /** Report progress without writing anything. */
  dryRun?: boolean;
}

export interface MigrateLegacyResult {
  /** Keys carried up, as `key -> scope`. */
  migrated: Record<string, Scope>;
  /** Keys that had a legacy value this build could not parse. */
  unparseable: string[];
  /**
   * Keys whose write failed -- offline, signed out, refused. When any did, the
   * marker is not written, so the migration runs again next time.
   */
  failed: string[];
  /** True when the marker said this had already run. */
  alreadyDone: boolean;
}

/**
 * Versioned, because what the migration does has changed.
 *
 * v1 skipped device-scoped settings: the device store reads their old key names
 * in place, so copying them looked like making a second copy of a value that was
 * being read fine. That was true right up until the old names are deleted, at
 * which point every one of them -- brightness, keep awake, the backend address,
 * the gateway, the VHF tuning -- would silently revert to its default on every
 * install that had ever set it.
 *
 * Bumping the marker re-runs the whole thing, which is safe: a setting a layer
 * already holds is skipped.
 *
 * v3 is the same migration over more declarations. OceanSentinel's settings
 * burndown (2026-09-25) gave legacy keys to settings that had none, and an
 * install already carrying the v2 marker would skip every one of them. So a
 * release that adds a `legacy` entry bumps this.
 */
export const DEFAULT_MARKER_KEY = 'sentinel.migrated.legacy.v3';

/** Beside the marker: the settings an unfinished run has already dealt with. */
const progressKeyFor = (markerKey: string) => `${markerKey}.settled`;

/** The settings an earlier, unfinished run settled. Empty when there was none, or it cannot be read. */
function readSettled(storage: StorageLike, markerKey: string): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(progressKeyFor(markerKey)) ?? '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string') : []);
  } catch {
    return new Set();
  }
}

/**
 * **Call this only after every cloud layer has finished `load()`.**
 *
 * A setting reads as unconfigured while its layer is still loading, and this
 * function writes into anything unconfigured. Run it too early and it would push
 * a stale local value over whatever the account already holds — turning a
 * migration into the data loss it exists to prevent. The `writableScopes` list
 * is the second half of that guard: a scope with no store attached is not a
 * place to migrate into.
 */
export async function migrateLegacyKeys<D extends Record<string, AnySpec>>(
  options: MigrateLegacyOptions<D>
): Promise<MigrateLegacyResult> {
  const {
    registry,
    settings,
    app,
    storage,
    writableScopes,
    platform = { native: false },
    devicePrefix = DEFAULT_PREFIX,
    markerKey = DEFAULT_MARKER_KEY,
    dryRun = false,
  } = options;

  const result: MigrateLegacyResult = { migrated: {}, unparseable: [], failed: [], alreadyDone: false };

  try {
    if (storage.getItem(markerKey)) {
      result.alreadyDone = true;
      return result;
    }
  } catch {
    /* Storage unreadable: attempt the migration rather than skip it. Writing a
       value that is already there is harmless; losing one is not. */
  }

  /*
    What an earlier run already settled is not looked at again.

    A run in which one write failed leaves the marker off so that it runs again,
    and "does a layer hold a value?" was the only thing that kept it off the
    settings that had landed. Clearing one of them in between empties its layer,
    so the next run found it unset and wrote the old value back.
  */
  const settled = readSettled(storage, markerKey);

  for (const definition of registry.all()) {
    if (settled.has(definition.key)) continue;
    const legacyKeys = definition.legacy?.[app];
    if (!legacyKeys || legacyKeys.length === 0) continue;

    // Narrowest declared scope that something can actually be written to.
    const target = [...writableScopes].reverse().find((scope) => definition.scopes.includes(scope));
    if (!target) continue;

    /*
      A device-scoped setting needs a different question asked.

      Its legacy key is read IN PLACE by the device store, so the resolution
      chain reports it as configured whether or not it has ever been written
      under the namespaced name. Asking the chain would therefore skip it -- and
      it would keep skipping it right up until the old names are deleted, at
      which point the value disappears. So the storage is asked directly: is
      there a namespaced value yet?
    */
    if (target === 'device') {
      let own: string | null = null;
      try {
        own = storage.getItem(`${devicePrefix}${definition.key}`);
      } catch {
        own = null;
      }
      if (own !== null) {
        settled.add(definition.key);
        continue;
      }
    } else if (settings.source(definition.key) !== 'unset' && settings.source(definition.key) !== 'default') {
      /*
        Skip only when a real LAYER already holds a value -- not when the declared
        default is answering.

        This was `isConfigured`, which is true for both, and that silently dropped
        the legacy value of any setting that has a default. It went unnoticed
        while every defaulted setting happened to be device-scoped and therefore
        never migrated; the first account-scoped one with a default -- the log
        book's quick-tap presets -- would have lost a navigator's edited list on
        upgrade and shown them the starter list instead.
      */
      settled.add(definition.key);
      continue;
    }

    let raw: string | null = null;
    for (const legacy of legacyKeys) {
      try {
        raw = storage.getItem(legacy);
      } catch {
        raw = null;
      }
      if (raw !== null) break;
    }
    if (raw === null) continue;

    const parsed = definition.type.parse(definition.upgrade ? definition.upgrade(raw) : raw);
    if (parsed === undefined) {
      result.unparseable.push(definition.key);
      continue;
    }

    /*
      A legacy value identical to the declared default is not worth writing. It
      would turn "nobody has said" into "somebody chose this", which is a real
      difference: the settings screen shows one as an empty field and the other
      as an answer.
    */
    const fallback = defaultFor(definition, platform);
    if (fallback !== undefined && definition.type.serialize(parsed) === definition.type.serialize(fallback)) {
      continue;
    }

    if (dryRun) {
      result.migrated[definition.key] = target;
      continue;
    }

    try {
      await settings.set(definition.key, parsed, { scope: target });
      result.migrated[definition.key] = target;
      settled.add(definition.key);
    } catch {
      /*
        Offline, signed out, or refused. Carry on with the rest, but leave the
        marker unwritten below so the whole migration runs again next time; the
        legacy key is still in storage for it. Anything that did land is in
        `settled`, so that run leaves it alone, cleared since or not.
      */
      result.failed.push(definition.key);
    }
  }

  /*
    The marker goes down only when every write landed (review S-09). It used to
    be written regardless, so a first start with no network recorded the
    migration as done and the values it could not carry were never tried again.
    An unparseable value does not hold it back: no later run could read it either.
  */
  if (!dryRun) {
    try {
      if (result.failed.length === 0) {
        storage.setItem(markerKey, new Date().toISOString());
        storage.removeItem(progressKeyFor(markerKey));
      } else {
        storage.setItem(progressKeyFor(markerKey), JSON.stringify([...settled]));
      }
    } catch {
      /* Unmarked: it will run again next boot and be a no-op for anything that
         landed, because a configured setting is skipped. */
    }
  }

  return result;
}
