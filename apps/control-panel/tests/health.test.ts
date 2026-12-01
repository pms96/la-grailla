import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { HEALTH_STALE_MS, PUBLISH_STALE_MS, assessSubscription, healthOverview } from '@/lib/queries';
import { probeTenantHealth } from '@/lib/services/health';
import { TENANT_JOBS } from '@/lib/services/crons';
import { verifyDomainManually } from '@/lib/services/domains';
import { publishSubscription } from '@/lib/services/snapshot';
import { generateMasterKey } from '@grailla/contracts';
import { freshStore, makeOperator, resetControlDb, rootCreateTenant } from './helpers';

process.env.PLATFORM_CRON_MASTER = generateMasterKey();
const NOW = 1_800_000_000_000;
const fresh = new Date(NOW - 60_000);
const base = { published: true, publishedAt: new Date(NOW - 3_600_000), health: { checkedAt: fresh, ok: true, status: 'ok', error: null }, crons: [], lastMigration: null };

describe('assessSubscription', () => {
  it('todo bien', () => expect(assessSubscription(base, NOW)).toEqual({ level: 'ok', problems: [] }));

  it('sin publicar: sin datos, no es un fallo', () => {
    expect(assessSubscription({ ...base, published: false }, NOW).level).toBe('unknown');
  });

  it('no responde = falla; degradado = atención; comprobación antigua = atención', () => {
    expect(assessSubscription({ ...base, health: { ...base.health, ok: false, status: 'unreachable', error: 'timeout' } }, NOW).level).toBe('bad');
    expect(assessSubscription({ ...base, health: { ...base.health, ok: false, status: 'degraded', error: 'Esquema atrasado' } }, NOW).level).toBe('warn');
    const stale = assessSubscription({ ...base, health: { ...base.health, checkedAt: new Date(NOW - HEALTH_STALE_MS - 1) } }, NOW);
    expect(stale.level).toBe('warn');
    expect(stale.problems[0]).toMatch(/disparador/);
  });

  it('tareas: un fallo avisa, tres seguidos fallan', () => {
    expect(assessSubscription({ ...base, crons: [{ job: 'reconcile-payments', consecutiveFailures: 1, lastError: 'HTTP 503' }] }, NOW).level).toBe('warn');
    const bad = assessSubscription({ ...base, crons: [{ job: 'reconcile-payments', consecutiveFailures: 3, lastError: 'HTTP 503' }] }, NOW);
    expect(bad.level).toBe('bad');
    expect(bad.problems[0]).toMatch(/desde hace 3/);
  });

  // Lote 22: la salud se sondea 2 veces al día (cada 12 h); con el límite de antes (20 min) CADA cliente aparecería con «comprobación antigua» casi todo el día.
  it('una comprobación de salud de hace unas horas NO es antigua; solo lo es pasado el ciclo de 12 h con holgura', () => {
    expect(HEALTH_STALE_MS).toBeGreaterThan(TENANT_JOBS.health.intervalMs);
    expect(assessSubscription({ ...base, health: { ...base.health, checkedAt: new Date(NOW - 11 * 3_600_000) } }, NOW).level).toBe('ok');
    expect(assessSubscription({ ...base, health: { ...base.health, checkedAt: new Date(NOW - 15 * 3_600_000) } }, NOW).level).toBe('warn');
  });

  it('una migración fallida y un registro sin republicar se señalan', () => {
    expect(assessSubscription({ ...base, lastMigration: { status: 'FAILED', error: 'P3018\nmás' } }, NOW)).toMatchObject({ level: 'bad' });
    const old = assessSubscription({ ...base, publishedAt: new Date(NOW - PUBLISH_STALE_MS - 1) }, NOW);
    expect(old.level).toBe('warn');
    expect(old.problems[0]).toMatch(/36 h/);
  });
});

describe('probeTenantHealth', () => {
  const detail = (over: Record<string, unknown> = {}) => ({
    status: 'ok', version: 'dev', platform: true, tenantId: 'x', db: { ok: true, latencyMs: 3 },
    schema: { applied: '20261009090000_reconcile_queue', expected: '20261009090000_reconcile_queue', minRequired: '20261009090000_reconcile_queue', upToDate: true },
    onboarding: { complete: true, missing: [] }, ...over,
  });
  const fetchOf = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
  const target = { tenantId: '01JAAAAAAAAAAAAAAAAAAAAAAA', host: 'a.test', declaredSchema: '20261009090000_reconcile_queue' };

  it('sin problemas', async () => {
    const r = await probeTenantHealth(target, { fetchImpl: fetchOf(200, detail()) });
    expect(r).toMatchObject({ reachable: true, problems: [] });
  });

  // H-197: el front ahora dice si pudo comprobar que la BD es de este cliente (`tenantMarkerState`). Sin marca en un cliente nuevo o con la lectura fallida, el aislamiento entre
  // clientes queda sin comprobar: el panel lo enseña como motivo (antes solo veía «degradado» sin causa).
  describe('marca de la BD sin comprobar (H-197)', () => {
    it('`unreadable`: se señala, aunque el estado sea ok, y no es un fallo grave', async () => {
      const r = await probeTenantHealth(target, { fetchImpl: fetchOf(200, detail({ status: 'degraded', tenantMarker: null, tenantMarkerState: 'unreadable' })) });
      expect(r).toMatchObject({ reachable: true, severe: false });
      expect(r.problems.join(' ')).toMatch(/marca de la BD/i);
    });
    it('`missing` con el cliente degradado: se señala la falta de marca', async () => {
      const r = await probeTenantHealth(target, { fetchImpl: fetchOf(200, detail({ status: 'degraded', tenantMarker: null, tenantMarkerState: 'missing' })) });
      expect(r.problems.join(' ')).toMatch(/sin marca/i);
    });
    it('`missing` con el cliente ok (cliente anterior a la plataforma) NO es un problema; un estado futuro desconocido tampoco rompe la lectura', async () => {
      expect(await probeTenantHealth(target, { fetchImpl: fetchOf(200, detail({ tenantMarker: null, tenantMarkerState: 'missing' })) })).toMatchObject({ reachable: true, problems: [] });
      expect(await probeTenantHealth(target, { fetchImpl: fetchOf(200, detail({ tenantMarkerState: 'algo-nuevo' })) })).toMatchObject({ reachable: true, problems: [] });
    });
  });

  // H-175 (fase 5): lo que es un fallo TÉCNICO grave (`severe`) cuenta como fallo de la tarea de salud en el disparador; lo leve (datos sin completar) sigue siendo un aviso.
  describe('severe (H-175)', () => {
    const severeOf = async (over: Record<string, unknown>, tgt = target) => {
      const r = await probeTenantHealth(tgt, { fetchImpl: fetchOf(503, detail(over)) });
      return r.reachable ? r.severe : undefined;
    };
    it('es false con la web sana y con un problema leve (datos sin completar)', async () => {
      expect(await severeOf({})).toBe(false);
      expect(await severeOf({ onboarding: { complete: false, missing: ['legal_notice'] } })).toBe(false);
    });
    it('la BD no responde', async () => expect(await severeOf({ db: { ok: false, latencyMs: 3 } })).toBe(true));
    it('la BD es de OTRO cliente', async () => expect(await severeOf({ tenantMarker: '01JBBBBBBBBBBBBBBBBBBBBBBB' })).toBe(true));
    it('el marcado de la BD que coincide con el cliente NO es grave', async () => expect(await severeOf({ tenantMarker: target.tenantId })).toBe(false));
    it('el front no sirve a este cliente (mantenimiento por esquema)', async () => expect(await severeOf({ serving: false })).toBe(true));
    it('esquema atrasado', async () => {
      const stale = { schema: { applied: '20261008213000_contact_inbox', expected: '20261009090000_reconcile_queue', minRequired: '20261009090000_reconcile_queue', upToDate: false } };
      expect(await severeOf(stale)).toBe(true);
    });
    it('la BD por detrás del registro (tras un PITR)', async () => {
      expect(await severeOf({ schema: { applied: '20261008213000_contact_inbox', expected: '20261009090000_reconcile_queue', minRequired: '20261008213000_contact_inbox', upToDate: true } })).toBe(true);
    });
    // H-248: este caso se modelaba con `serving: true`, pero en producción el registro por debajo del mínimo del front HACE que el front ponga al cliente en mantenimiento (`serving: false`,
    // `gateBySchema` mira lo que declara el registro): el cliente no sirve hasta corregir el registro, y eso SÍ es grave.
    it('la BD por DELANTE del registro con el registro por debajo del mínimo del front: el front entra en mantenimiento (serving false) y es grave', async () => {
      expect(await severeOf({ serving: false }, { ...target, declaredSchema: '20261008213000_contact_inbox' })).toBe(true);
    });
    it('la BD por delante del registro pero con el front sirviendo con normalidad (registro algo atrasado, suficiente) no es grave', async () => {
      expect(await severeOf({ serving: true }, { ...target, declaredSchema: '20261008213000_contact_inbox' })).toBe(false);
    });
  });

  it('detecta deriva entre lo declarado en el registro y lo que hay en la BD', async () => {
    const r = await probeTenantHealth({ ...target, declaredSchema: '20261008213000_contact_inbox' }, { fetchImpl: fetchOf(200, detail()) });
    expect(r.problems.join()).toMatch(/Deriva/);
  });

  // H-043: tras un PITR o una restauración, el registro puede decir N y la BD estar en N−1. El front decide con el registro (sirve), pero las lecturas del modelo nuevo
  // dan 500: eso NO es una simple «deriva» (degraded), es un cliente roto que hay que marcar como bloqueado y resincronizar.
  it('H-043: si la BD está POR DETRÁS de lo que declara el registro, lo dice con claridad y lo marca como bloqueante', async () => {
    const stale = detail({ schema: { applied: '20261008213000_contact_inbox', expected: '20261009090000_reconcile_queue', minRequired: '20261009090000_reconcile_queue', upToDate: false } });
    const r = await probeTenantHealth(target, { fetchImpl: fetchOf(200, stale) });
    expect(r.reachable).toBe(true);
    if (r.reachable) {
      expect(r.schemaBlocking).toBe(true);
      expect(r.problems.join(' · ')).toMatch(/POR DETRÁS/);
      expect(r.problems.join(' · ')).toMatch(/restauración|PITR/i);
    }
  });

  it('H-043: una BD POR DELANTE del registro (registro sin actualizar) es deriva, pero no bloquea: el front se pone en mantenimiento él solo', async () => {
    const r = await probeTenantHealth({ ...target, declaredSchema: '20261008213000_contact_inbox' }, { fetchImpl: fetchOf(200, detail()) });
    expect(r.reachable && r.schemaBlocking).toBe(false);
    expect(r.problems.join()).toMatch(/Deriva/);
  });

  it('H-043: una BD con esquema anterior al mínimo del front bloquea aunque el registro esté al día', async () => {
    const r = await probeTenantHealth(target, { fetchImpl: fetchOf(200, detail({ schema: { applied: '20261008213000_contact_inbox', expected: '20261009090000_reconcile_queue', minRequired: '20261009090000_reconcile_queue', upToDate: false } })) });
    expect(r.reachable && r.schemaBlocking).toBe(true);
  });

  it('un 401 explica que el front no acepta el secreto; HTML o texto → no válido', async () => {
    const r = await probeTenantHealth(target, { fetchImpl: fetchOf(401, { error: 'No autorizado' }) });
    expect(r).toMatchObject({ reachable: false });
    expect(r.problems[0]).toMatch(/rechazó el secreto/);
    const html = await probeTenantHealth(target, { fetchImpl: async () => new Response('<html>', { status: 200 }) });
    expect(html.reachable).toBe(false);
  });

  it('la salud pública mínima ({status:ok}) NO basta: se necesita el detalle', async () => {
    expect((await probeTenantHealth(target, { fetchImpl: fetchOf(200, { status: 'ok' }) })).reachable).toBe(false);
  });
});

describe('healthOverview', () => {
  beforeEach(resetControlDb);
  it('ordena primero lo que falla y no incluye clientes en borrado', async () => {
    const { actor } = await makeOperator('SUPERADMIN');
    const store = freshStore();
    const mk = async () => {
      const t = await rootCreateTenant();
      await verifyDomainManually(t.domain.id, actor);
      await publishSubscription(t.subscription.id, actor, store);
      return t;
    };
    const ok = await mk();
    const bad = await mk();
    const gone = await mk();
    await prisma.tenant.update({ where: { id: gone.tenant.id }, data: { status: 'DELETED' } });
    await prisma.tenantHealth.create({ data: { subscriptionId: ok.subscription.id, checkedAt: new Date(), ok: true, status: 'ok' } });
    await prisma.tenantHealth.create({ data: { subscriptionId: bad.subscription.id, checkedAt: new Date(), ok: false, status: 'unreachable', error: 'timeout' } });
    const rows = await healthOverview();
    expect(rows.map((r) => [r.tenantId, r.level])).toEqual([[bad.tenant.id, 'bad'], [ok.tenant.id, 'ok']]);
  });
});
