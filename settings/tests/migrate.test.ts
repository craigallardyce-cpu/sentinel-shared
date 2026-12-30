import { describe, expect, it } from 'vitest';
import { createAccountStore, createVesselStore } from '../src/cloudStore.js';
import { createDeviceStore } from '../src/deviceStore.js';
import { FLEET_SETTINGS } from '../src/fleet.js';
import { DEFAULT_MARKER_KEY, migrateLegacyKeys } from '../src/migrate.js';
import { createRegistry, defineSetting } from '../src/registry.js';
import { createSettingsStore } from '../src/store.js';
import { boolType, stringType } from '../src/valueTypes.js';
import type { SupabaseLike } from '../src/cloudStore.js';
import type { StorageLike } from '../src/deviceStore.js';

function storage(seed: Record<string, string> = {}): StorageLike & { map: Map<string, string> } {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

/** Records what was merged, so a test can assert which layer received a value. */
function client(rows: Record<string, Record<string, unknown> | null> = {}) {
  const merged: Array<{ fn: string; args: unknown }> = [];
  const updated: Array<{ table: string; payload: unknown }> = [];
  const api: SupabaseLike = {
    from: (table: string) => ({
      select: () => ({ match: () => ({ maybeSingle: async () => ({ data: rows[table] ?? null, error: null }) }) }),
      update: (payload: unknown) => ({
        match: async () => {
          updated.push({ table, payload });
          return { error: null };
        },
      }),
    }),
    rpc: async (fn: string, args?: Record<string, unknown>) => {
      merged.push({ fn, args });
      return { data: null, error: null };
    },
  };
  return { api, merged, updated };
}

/** OceanSentinel as it is today: everything flat, in localStorage. */
const OCEAN_BEFORE = {
  vessel_boat_name: 'Saorsa',
  vessel_mmsi: '366895720',
  vessel_type: 'Sloop',
  vhf_retention_days: '30',
  log_auto_interval: '15',
  log_included_nmea: '["position","wind","depth"]',
  /*
    The real stored shape, not a convenient one. These have always been
    `{ id, label, text }` records; a fixture of plain strings here is what let the
    setting be declared as a list of strings and still pass.
  */
  log_quick_tap_presets:
    '[{"id":"preset_1","label":"+ Watch Handover","text":"Watch handover completed."},' +
    '{"id":"custom_1","label":"+ Reefed main","text":"Reefed the main to the first reef."}]',
  // Device-scoped: read in place, never migrated.
  night_brightness: '45',
  ocean_sentinel_keep_awake: 'true',
  vessel_use_metric: '1',
};

function build(seed: Record<string, string>, rows: Record<string, Record<string, unknown> | null> = {}) {
  const store = storage(seed);
  const { api, merged, updated } = client(rows);
  const account = createAccountStore(api, 'user-1');
  const vessel = createVesselStore(api, async () => ({ id: 'v-uuid-1', vesselSlug: 'sentinel' }));
  const device = createDeviceStore(store, { app: 'ocean', registry: FLEET_SETTINGS });
  const settings = createSettingsStore({ registry: FLEET_SETTINGS, stores: [account, vessel, device] });
  return { store, api, merged, updated, account, vessel, settings };
}

describe('migrating OceanSentinel', () => {
  it('carries every legacy value to the layer that owns it', async () => {
    const { store, settings, account, vessel, merged, updated } = build(OCEAN_BEFORE);
    await Promise.all([account.load(), vessel.load()]);

    const result = await migrateLegacyKeys({
      registry: FLEET_SETTINGS,
      settings,
      app: 'ocean',
      storage: store,
      writableScopes: ['account', 'vessel', 'device'],
    });

    expect(result.migrated).toEqual({
      'vessel.name': 'vessel',
      'vessel.mmsi': 'vessel',
      'vessel.type': 'vessel',
      'vhf.retention_days': 'account',
      'logbook.auto_interval_min': 'account',
      'logbook.included_nmea': 'account',
      'logbook.quick_tap_presets': 'account',
      // Device-scoped values are copied forward too. They used to be skipped,
      // because the device store reads their old key names in place -- which is
      // true right up until those names are deleted, and then every one of them
      // reverts to its default on every install that had ever set it.
      'display.night_brightness': 'device',
      'display.keep_awake': 'device',
      'units.metric': 'device',
    });

    // Identity went to its own columns on public.vessels; the rest merged into a blob.
    expect(updated.map((u) => u.table)).toEqual(['vessels', 'vessels', 'vessels']);
    // Four account settings, four merges -- one key each, never a whole blob.
    expect(merged.map((m) => m.fn)).toEqual(Array(4).fill('merge_user_settings'));
    expect(merged.every((m) => Object.keys((m.args as { patch: object }).patch).length === 1)).toBe(true);

    // And they are written under the namespaced name, which is what makes
    // deleting the old ones safe.
    expect(store.getItem('sentinel.display.night_brightness')).toBe('45');
    expect(store.getItem('sentinel.display.keep_awake')).toBe('true');
    expect(settings.get('display.night_brightness')).toBe(45);
    expect(settings.get('units.metric')).toBe(true);
  });

  it('folds a 0-360 apparent wind angle onto the angle off the bow as it carries it', async () => {
    const { store, settings, account, vessel, merged } = build({ alarm_awa_min: '330', alarm_awa_max: '-150' });
    await Promise.all([account.load(), vessel.load()]);

    const result = await migrateLegacyKeys({
      registry: FLEET_SETTINGS,
      settings,
      app: 'ocean',
      storage: store,
      writableScopes: ['vessel', 'device'],
    });

    expect(result.migrated).toEqual({ 'alarms.awa_min_deg': 'device', 'alarms.awa_max_deg': 'device' });
    expect(result.unparseable).toEqual([]);
    expect(merged).toEqual([]);
    expect(store.getItem('sentinel.alarms.awa_min_deg')).toBe('30');
    expect(store.getItem('sentinel.alarms.awa_max_deg')).toBe('150');
  });

  it('ignores a retired setting an older app version left behind', async () => {
    // ai.model (legacy gemini_model) was retired when the server took over
    // choosing the AI model. Installs still hold it in the account blob and in
    // localStorage; neither may throw, be migrated, or surface in the registry.
    const { store, settings, account, vessel } = build(
      { ...OCEAN_BEFORE, gemini_model: 'gemini-2.5-flash' },
      { user_settings: { settings: { 'ai.model': 'gemini-2.5-pro', 'vhf.retention_days': '7' } } },
    );
    await Promise.all([account.load(), vessel.load()]);

    const result = await migrateLegacyKeys({
      registry: FLEET_SETTINGS,
      settings,
      app: 'ocean',
      storage: store,
      writableScopes: ['account', 'vessel', 'device'],
    });

    expect(Object.keys(result.migrated)).not.toContain('ai.model');
    expect(settings.get('vhf.retention_days')).toBe(7);
    expect(settings.snapshot()).not.toHaveProperty('ai.model');
  });

  it('does not run twice', async () => {
    const { store, settings, account, vessel } = build(OCEAN_BEFORE);
    await Promise.all([account.load(), vessel.load()]);
    const options = {
      registry: FLEET_SETTINGS,
      settings,
      app: 'ocean' as const,
      storage: store,
      writableScopes: ['account', 'vessel', 'device'] as const,
    };

    await migrateLegacyKeys(options);
    expect(store.getItem(DEFAULT_MARKER_KEY)).toBeTruthy();

    const second = await migrateLegacyKeys(options);
    expect(second.alreadyDone).toBe(true);
    expect(second.migrated).toEqual({});
  });

  it('runs again on an install that only carries the v2 marker', async () => {
    /*
      The reason the marker moved. OceanSentinel's burndown gave legacy keys to
      settings that had none; an install already marked v2 would otherwise skip
      every one of them.
    */
    expect(DEFAULT_MARKER_KEY).toBe('sentinel.migrated.legacy.v3');
    const { store, settings } = build({
      'sentinel.migrated.legacy.v2': '2026-09-01T00:00:00.000Z',
      vessel_advisory_watch_hours: '6',
      vessel_routes_locked: 'false',
      vessel_show_filed_route: '1',
      vessel_console_range_hours: '24',
    });

    const result = await migrateLegacyKeys({
      registry: FLEET_SETTINGS,
      settings,
      app: 'ocean',
      storage: store,
      writableScopes: ['vessel', 'device'],
    });

    expect(result.alreadyDone).toBe(false);
    expect(result.migrated).toMatchObject({
      'advisory.watch_hours': 'device',
      'chart.routes_locked': 'device',
      'chart.show_filed_route': 'device',
      'logbook.instruments_range_hours': 'device',
    });
    expect(store.getItem('sentinel.advisory.watch_hours')).toBe('6');
    expect(settings.get('chart.routes_locked')).toBe(false);
    expect(settings.get('logbook.instruments_range_hours')).toBe(24);
  });

  it('never overwrites a value the account already holds', async () => {
    // The cloud is the authority. A device that has been offline for a month
    // must not push its stale copy over what somebody set elsewhere.
    const { store, settings, account, vessel, merged } = build(OCEAN_BEFORE, {
      user_settings: { settings: { 'vhf.retention_days': '7', 'logbook.auto_interval_min': '30' } },
    });
    await Promise.all([account.load(), vessel.load()]);

    const result = await migrateLegacyKeys({
      registry: FLEET_SETTINGS,
      settings,
      app: 'ocean',
      storage: store,
      writableScopes: ['account', 'vessel', 'device'],
    });

    expect(result.migrated['vhf.retention_days']).toBeUndefined();
    expect(result.migrated['logbook.auto_interval_min']).toBeUndefined();
    expect(settings.get('vhf.retention_days')).toBe(7);
    expect(settings.get('logbook.auto_interval_min')).toBe(30);
    expect(merged.some((m) => JSON.stringify(m.args).includes('retention'))).toBe(false);
  });

  it('migrates only into scopes that have a store', async () => {
    const store = storage(OCEAN_BEFORE);
    const device = createDeviceStore(store, { app: 'ocean', registry: FLEET_SETTINGS });
    const settings = createSettingsStore({ registry: FLEET_SETTINGS, stores: [device] });

    const result = await migrateLegacyKeys({
      registry: FLEET_SETTINGS,
      settings,
      app: 'ocean',
      storage: store,
      writableScopes: ['device'],
    });

    /*
      Signed out: the device layer is all there is. Its values are carried
      forward, and the account and vessel ones are left where they are for a
      later, signed-in attempt.
    */
    expect(Object.values(result.migrated).every((scope) => scope === 'device')).toBe(true);
    expect(result.migrated['vessel.name']).toBeUndefined();
    expect(result.migrated['vhf.retention_days']).toBeUndefined();
    expect(store.getItem('vessel_boat_name')).toBe('Saorsa');
  });

  it('reports a value it cannot parse instead of writing nonsense', async () => {
    const { store, settings, account, vessel } = build({ vessel_mmsi: '12345', vhf_retention_days: '30' });
    await Promise.all([account.load(), vessel.load()]);

    const result = await migrateLegacyKeys({
      registry: FLEET_SETTINGS,
      settings,
      app: 'ocean',
      storage: store,
      writableScopes: ['account', 'vessel', 'device'],
    });

    // Five digits is not an MMSI, and a half-typed one silently stops own-ship
    // suppression -- so it is reported and left behind, not carried forward.
    expect(result.unparseable).toContain('vessel.mmsi');
    expect(result.migrated['vessel.mmsi']).toBeUndefined();
    expect(result.migrated['vhf.retention_days']).toBe('account');
  });

  it('leaves a legacy value that merely equals the default as unset', async () => {
    /*
      Otherwise "nobody has said" silently becomes "somebody chose this", and the
      settings screen shows an answer where it should show an empty field.

      Tested against a registry of its own rather than the fleet's, because no
      fleet setting currently reaches this branch: defaults exist only on the
      toggles, brightness and the dim interval, and every one of those is
      device-scoped and therefore read in place rather than migrated. The branch
      is here for the first account-scoped toggle somebody declares.
    */
    const registry = createRegistry({
      'alerts.email': defineSetting({
        scopes: ['account'],
        type: boolType,
        default: false,
        label: 'Email alerts',
        legacy: { ocean: ['ocean_email_alerts'] },
      }),
      'alerts.address': defineSetting({
        scopes: ['account'],
        type: stringType(),
        label: 'Alert address',
        placeholder: 'name@example.com',
        legacy: { ocean: ['ocean_alert_address'] },
      }),
    });

    const store = storage({ ocean_email_alerts: 'false', ocean_alert_address: 'crew@example.com' });
    const { api } = client();
    const account = createAccountStore(api, 'user-1');
    const settings = createSettingsStore({ registry, stores: [account] });
    await account.load();

    const result = await migrateLegacyKeys({
      registry,
      settings,
      app: 'ocean',
      storage: store,
      writableScopes: ['account'],
    });

    expect(result.migrated['alerts.email']).toBeUndefined();
    expect(result.migrated['alerts.address']).toBe('account');
  });

  it('reports what it would do without writing, for a dry run', async () => {
    const { store, settings, account, vessel, merged } = build(OCEAN_BEFORE);
    await Promise.all([account.load(), vessel.load()]);

    const result = await migrateLegacyKeys({
      registry: FLEET_SETTINGS,
      settings,
      app: 'ocean',
      storage: store,
      writableScopes: ['account', 'vessel', 'device'],
      dryRun: true,
    });

    expect(Object.keys(result.migrated).length).toBe(10);
    expect(merged).toEqual([]);
    expect(store.getItem(DEFAULT_MARKER_KEY)).toBeNull();
  });
});

describe('what makes deleting the old keys safe', () => {
  /*
    The whole point of the device pass, stated as the property that has to hold
    before the legacy names can go.
  */
  it('leaves every device value readable once its legacy key is gone', async () => {
    const { store, settings, account, vessel } = build(OCEAN_BEFORE);
    await Promise.all([account.load(), vessel.load()]);

    await migrateLegacyKeys({
      registry: FLEET_SETTINGS,
      settings,
      app: 'ocean',
      storage: store,
      writableScopes: ['account', 'vessel', 'device'],
    });

    // Simulate the next release: the legacy names are deleted from storage.
    for (const key of Object.keys(OCEAN_BEFORE)) store.removeItem(key);

    expect(settings.get('display.night_brightness')).toBe(45);
    expect(settings.get('display.keep_awake')).toBe(true);
    expect(settings.get('units.metric')).toBe(true);
  });

  it('would have lost all of them before the device pass existed', async () => {
    // The counterfactual, so the reason this pass exists cannot be forgotten:
    // without it the device store reads the old name in place, and deleting it
    // takes the value with it.
    const { store, settings } = build(OCEAN_BEFORE);
    for (const key of Object.keys(OCEAN_BEFORE)) store.removeItem(key);

    expect(settings.get('display.night_brightness')).toBe(60); // the declared default
    expect(settings.get('display.keep_awake')).toBe(false);
    expect(settings.get('units.metric')).toBe(false);
  });
});

describe('a migration that could not finish (review S-09)', () => {
  /** A server that answers reads but refuses every write until `online` is set. */
  function flaky() {
    const state = { online: false, merged: 0, updated: 0 };
    const api: SupabaseLike = {
      from: () => ({
        select: () => ({ match: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
        update: () => ({
          match: async () => {
            if (!state.online) return { error: { message: 'Failed to fetch' } };
            state.updated += 1;
            return { error: null };
          },
        }),
      }),
      rpc: async () => {
        if (!state.online) return { data: null, error: { message: 'Failed to fetch' } };
        state.merged += 1;
        return { data: null, error: null };
      },
    };
    return { api, state };
  }

  function setup() {
    const store = storage(OCEAN_BEFORE);
    const { api, state } = flaky();
    const account = createAccountStore(api, 'user-1');
    const vessel = createVesselStore(api, async () => ({ id: 'v-uuid-1', vesselSlug: 'sentinel' }));
    const device = createDeviceStore(store, { app: 'ocean', registry: FLEET_SETTINGS });
    const settings = createSettingsStore({ registry: FLEET_SETTINGS, stores: [account, vessel, device] });
    const options = {
      registry: FLEET_SETTINGS,
      settings,
      app: 'ocean' as const,
      storage: store,
      writableScopes: ['account', 'vessel', 'device'] as const,
    };
    return { store, state, account, vessel, settings, options };
  }

  it('leaves the marker unwritten when a write failed, and names what failed', async () => {
    const { store, account, vessel, options } = setup();
    await Promise.all([account.load(), vessel.load()]);

    const result = await migrateLegacyKeys(options);

    expect(result.failed.sort()).toEqual(
      [
        'logbook.auto_interval_min',
        'logbook.included_nmea',
        'logbook.quick_tap_presets',
        'vessel.mmsi',
        'vessel.name',
        'vessel.type',
        'vhf.retention_days',
      ].sort(),
    );
    // The device layer has no network to lose, so those still landed.
    expect(result.migrated).toEqual({
      'display.night_brightness': 'device',
      'display.keep_awake': 'device',
      'units.metric': 'device',
    });
    expect(store.getItem(DEFAULT_MARKER_KEY)).toBeNull();
    // The legacy values are still there for the next run.
    expect(store.getItem('vhf_retention_days')).toBe('30');
  });

  it('carries the rest on the next run once the server answers, then marks itself done', async () => {
    const { store, state, account, vessel, settings, options } = setup();
    await Promise.all([account.load(), vessel.load()]);
    await migrateLegacyKeys(options);

    state.online = true;
    const second = await migrateLegacyKeys(options);

    expect(second.alreadyDone).toBe(false);
    expect(second.failed).toEqual([]);
    expect(Object.keys(second.migrated).sort()).toEqual(
      [
        'logbook.auto_interval_min',
        'logbook.included_nmea',
        'logbook.quick_tap_presets',
        'vessel.mmsi',
        'vessel.name',
        'vessel.type',
        'vhf.retention_days',
      ].sort(),
    );
    // What landed the first time is not written again.
    expect(second.migrated).not.toHaveProperty('display.night_brightness');
    expect(state.merged).toBe(4);
    expect(state.updated).toBe(3);
    expect(settings.get('vhf.retention_days')).toBe(30);
    expect(store.getItem(DEFAULT_MARKER_KEY)).toBeTruthy();
  });

  it('does not bring back a value cleared between a failed run and the next', async () => {
    const { store, state, account, vessel, settings, options } = setup();
    await Promise.all([account.load(), vessel.load()]);
    expect((await migrateLegacyKeys(options)).migrated).toHaveProperty('display.night_brightness');
    expect(store.getItem('sentinel.display.night_brightness')).toBeTruthy();

    // Taken off by hand, straight from storage, so the old key is still there.
    store.removeItem('sentinel.display.night_brightness');
    state.online = true;
    const second = await migrateLegacyKeys(options);

    expect(second.migrated).not.toHaveProperty('display.night_brightness');
    expect(store.getItem('sentinel.display.night_brightness')).toBeNull();
    // Nothing is left behind once the migration is done.
    expect(store.getItem(`${DEFAULT_MARKER_KEY}.settled`)).toBeNull();
    expect(settings.get('vhf.retention_days')).toBe(30);
  });

  it('a dry run still writes no marker', async () => {
    const { store, state, account, vessel, options } = setup();
    state.online = true;
    await Promise.all([account.load(), vessel.load()]);
    const result = await migrateLegacyKeys({ ...options, dryRun: true });
    expect(result.failed).toEqual([]);
    expect(store.getItem(DEFAULT_MARKER_KEY)).toBeNull();
  });
});
