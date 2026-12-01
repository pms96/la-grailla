import { beforeEach, describe, expect, it } from 'vitest';
import { deriveCronSecret, generateMasterKey, parseMasterKey } from '@grailla/contracts';
import { prisma } from '@/lib/db';
import { DUE_GRACE_MS, HEALTH_RETRY_MS, MAX_BACKOFF_MS, RECONCILE_CALL_TIMEOUT_MS, TENANT_JOBS, dispatchTenantJobs, nextRunDelay } from '@/lib/services/crons';
import { verifyDomainManually } from '@/lib/services/domains';
import { publishSubscription } from '@/lib/services/snapshot';
import { freshStore, makeOperator, resetControlDb, rootCreateTenant } from './helpers';

const MASTER = generateMasterKey();
process.env.PLATFORM_CRON_MASTER = MASTER;
process.env.TENANT_URL_TEMPLATE = 'http://{host}:9999';

type Call = { url: string; auth: string };
function fakeFetch(handler: (host: string, path: string) => { status: number; body?: unknown } | Error, calls: Call[] = []) {
  return async (input: string, init?: RequestInit) => {
    const u = new URL(input);
    calls.push({ url: input, auth: String((init?.headers as Record<string, string>).Authorization) });
    expect(init?.redirect).toBe('manual');
    const r = handler(u.hostname, u.pathname);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  };
}

async function publishedTenant() {
  const { actor } = await makeOperator('SUPERADMIN');
  const { subscription, tenant, domain } = await rootCreateTenant();
  await verifyDomainManually(domain.id, actor);
  await publishSubscription(subscription.id, actor, freshStore());
  return { subscription, tenant, host: domain.host };
}

beforeEach(async () => {
  await resetControlDb();
});

describe('nextRunDelay', () => {
  const job = TENANT_JOBS['reconcile-payments'];
  it('éxito: intervalo menos el margen', () => expect(nextRunDelay(job, 0)).toBe(job.intervalMs - DUE_GRACE_MS));
  it('fallos: backoff exponencial con tope', () => {
    // La función es genérica: se prueba con una tarea de 1 h con un tope alto, que es donde el backoff dobla de verdad (con las tareas reales el tope es 1 h y ya lo alcanza el primer fallo).
    // Cada espera lleva el margen de vencimiento: así el reintento cae en la siguiente pasada horaria del disparador y no se salta una vuelta entera.
    const libre = { name: 'libre', intervalMs: 60 * 60_000, kind: 'cron' as const, maxBackoffMs: 8 * 3_600_000 };
    expect(nextRunDelay(libre, 1)).toBe(60 * 60_000 - DUE_GRACE_MS);
    expect(nextRunDelay(libre, 2)).toBe(2 * 60 * 60_000 - DUE_GRACE_MS);
    expect(nextRunDelay(libre, 3)).toBe(4 * 60 * 60_000 - DUE_GRACE_MS);
    expect(nextRunDelay(libre, 30)).toBe(8 * 3_600_000 - DUE_GRACE_MS);
    expect(nextRunDelay({ ...libre, maxBackoffMs: undefined }, 30)).toBe(MAX_BACKOFF_MS - DUE_GRACE_MS);
    expect(nextRunDelay(TENANT_JOBS['cleanup-waiting-room'], 30)).toBe(MAX_BACKOFF_MS - DUE_GRACE_MS);
  });
  it('un cobro pendiente (reconcile) nunca espera más de 1 h tras fallos, aunque el cliente lleve horas fallando', () => {
    expect(nextRunDelay(job, 1)).toBe(60 * 60_000 - DUE_GRACE_MS);
    expect(nextRunDelay(job, 30)).toBe(60 * 60_000 - DUE_GRACE_MS);
    expect(job.maxBackoffMs).toBe(60 * 60_000);
  });

  // Lote 22: Neon en plan gratuito se apaga a los 5 min sin uso y se cobra por horas de cómputo; una tarea cada 5 min lo mantenía encendido las 24 h.
  it('cadencias: salud 2 veces al día, pagos y sala de espera cada hora, conciliación con la pasarela a diario', () => {
    expect(TENANT_JOBS.health.intervalMs).toBe(12 * 60 * 60_000);
    expect(TENANT_JOBS['reconcile-payments'].intervalMs).toBe(60 * 60_000);
    expect(TENANT_JOBS['cleanup-waiting-room'].intervalMs).toBe(60 * 60_000);
    expect(TENANT_JOBS['reconcile-gateway'].intervalMs).toBe(24 * 60 * 60_000);
  });
  it('la salud, con éxito, espera 12 h menos el margen', () => expect(nextRunDelay(TENANT_JOBS.health, 0)).toBe(TENANT_JOBS.health.intervalMs - DUE_GRACE_MS));
  it('la salud que FALLA se reintenta en 1 h, no a las 12 h: una caída no puede pasar medio día sin confirmarse', () => {
    expect(HEALTH_RETRY_MS).toBe(60 * 60_000);
    expect(nextRunDelay(TENANT_JOBS.health, 1)).toBe(HEALTH_RETRY_MS - DUE_GRACE_MS);
    expect(nextRunDelay(TENANT_JOBS.health, 7)).toBe(HEALTH_RETRY_MS - DUE_GRACE_MS);
  });
  it('el margen de vencimiento cubre la llamada más lenta y el retraso del disparador horario (si no, la tarea saltaría una hora y correría cada 2 h)', () => {
    expect(DUE_GRACE_MS).toBeGreaterThanOrEqual(RECONCILE_CALL_TIMEOUT_MS + 5 * 60_000);
    for (const j of Object.values(TENANT_JOBS)) expect(nextRunDelay(j, 0)).toBeLessThan(j.intervalMs - RECONCILE_CALL_TIMEOUT_MS);
  });
});

describe('dispatchTenantJobs', () => {
  it('llama a cada cliente publicado con SU secreto derivado y no sigue redirecciones', async () => {
    const a = await publishedTenant();
    const b = await publishedTenant();
    const calls: Call[] = [];
    const out = await dispatchTenantJobs({ jobs: ['reconcile-payments'], fetchImpl: fakeFetch(() => ({ status: 200 }), calls) });
    expect(out).toMatchObject({ due: 2, ran: 2, ok: 2, failed: 0, deferred: 0 });
    const secretA = await deriveCronSecret(parseMasterKey(MASTER), a.tenant.id);
    const secretB = await deriveCronSecret(parseMasterKey(MASTER), b.tenant.id);
    expect(calls.find((c) => c.url.includes(a.host))!.auth).toBe(`Bearer ${secretA}`);
    expect(calls.find((c) => c.url.includes(b.host))!.auth).toBe(`Bearer ${secretB}`);
    expect(secretA).not.toBe(secretB);
    expect(calls[0].url).toMatch(/^http:\/\/.+:9999\/api\/cron\/reconcile-payments$/);
  });

  it('no repite lo que aún no toca, y lo vuelve a lanzar cuando vence', async () => {
    const t = await publishedTenant();
    let clock = Date.now();
    const opts = { jobs: ['reconcile-payments'], now: () => clock, fetchImpl: fakeFetch(() => ({ status: 200 })) };
    expect((await dispatchTenantJobs(opts)).ran).toBe(1);
    expect((await dispatchTenantJobs(opts)).due).toBe(0);
    clock += TENANT_JOBS['reconcile-payments'].intervalMs;
    expect((await dispatchTenantJobs(opts)).ran).toBe(1);
    const state = await prisma.cronState.findUniqueOrThrow({ where: { subscriptionId_job: { subscriptionId: t.subscription.id, job: 'reconcile-payments' } } });
    expect(state).toMatchObject({ lastStatus: 'ok', lastHttp: 200, consecutiveFailures: 0 });
  });

  it('un disparador horario que llega unos minutos antes de cumplirse la hora encuentra la tarea vencida (no salta una vuelta entera)', async () => {
    await publishedTenant();
    let clock = Date.now();
    const opts = { jobs: ['reconcile-payments'], now: () => clock, fetchImpl: fakeFetch(() => ({ status: 200 })) };
    expect((await dispatchTenantJobs(opts)).ran).toBe(1);
    clock += 52 * 60_000; // el disparador del panel llega con retraso o antes de tiempo: con un margen de 1 min la tarea no tocaba y esperaba otra hora entera
    expect((await dispatchTenantJobs(opts)).ran).toBe(1);
  });

  it('un cliente que falla se espacia solo y NO frena a los demás', async () => {
    const bad = await publishedTenant();
    const good = await publishedTenant();
    let clock = Date.now();
    const handler = (host: string) => (host === bad.host ? { status: 503 } : { status: 200 });
    const run = () => dispatchTenantJobs({ jobs: ['reconcile-payments'], now: () => clock, fetchImpl: fakeFetch(handler) });

    expect(await run()).toMatchObject({ ran: 2, ok: 1, failed: 1 });
    const state = (id: string) => prisma.cronState.findUniqueOrThrow({ where: { subscriptionId_job: { subscriptionId: id, job: 'reconcile-payments' } } });
    expect(await state(bad.subscription.id)).toMatchObject({ consecutiveFailures: 1, lastStatus: 'error', lastHttp: 503 });

    // Con la tarea cada hora, el tope de espera tras un fallo es la propia hora: el que falla se reintenta en cada pasada (no se abandona ni se espera de más) y NO frena al sano.
    clock += 49 * 60_000; // todavía no toca ninguno (la hora menos el margen de 10 min)
    expect((await run()).due).toBe(0);
    clock += 2 * 60_000; // 51 min: tocan los dos
    expect(await run()).toMatchObject({ ran: 2, ok: 1, failed: 1 });
    expect((await state(bad.subscription.id)).consecutiveFailures).toBe(2);
    expect((await state(good.subscription.id)).consecutiveFailures).toBe(0);
  });

  it('un error de red o un 401 quedan anotados sin lanzar excepción', async () => {
    const a = await publishedTenant();
    const out = await dispatchTenantJobs({ jobs: ['cleanup-waiting-room'], fetchImpl: fakeFetch(() => new Error('connect ECONNREFUSED')) });
    expect(out.failed).toBe(1);
    const s = await prisma.cronState.findFirstOrThrow({ where: { subscriptionId: a.subscription.id } });
    expect(s.lastError).toMatch(/ECONNREFUSED/);
    const unauthorized = await dispatchTenantJobs({ jobs: ['reconcile-payments'], fetchImpl: fakeFetch(() => ({ status: 401 })) });
    expect(unauthorized.failed).toBe(1);
    const u = await prisma.cronState.findFirstOrThrow({ where: { subscriptionId: a.subscription.id, job: 'reconcile-payments' } });
    expect(u.lastError).toMatch(/rechazó el secreto/);
  });

  it('respeta el presupuesto de tiempo: lo que no cabe queda diferido y se atiende primero en la siguiente', async () => {
    const tenants = [await publishedTenant(), await publishedTenant(), await publishedTenant()];
    let clock = Date.now();
    const fetchImpl = async () => {
      clock += 10_000; // cada llamada «tarda» 10 s
      return new Response('{}', { status: 200 });
    };
    const first = await dispatchTenantJobs({ jobs: ['reconcile-payments'], now: () => clock, budgetMs: 15_000, callTimeoutMs: 1_000, concurrency: 1, fetchImpl });
    expect(first).toMatchObject({ due: 3, ran: 2, deferred: 1 });
    // La siguiente invocación atiende al que no llegó a correr (lastRunAt nulo va primero), no repite a los otros.
    const second = await dispatchTenantJobs({ jobs: ['reconcile-payments'], now: () => clock, budgetMs: 60_000, callTimeoutMs: 1_000, concurrency: 1, fetchImpl });
    expect(second.ran).toBe(1);
    const never = await prisma.cronState.count({ where: { job: 'reconcile-payments', lastRunAt: null } });
    expect(never).toBe(0);
    expect(tenants).toHaveLength(3);
  });

  it('no llama a clientes sin publicar ni en borrado, pero sí a uno suspendido (sus cobros en vuelo)', async () => {
    const live = await publishedTenant();
    await rootCreateTenant(); // sin dominio verificado ni publicar
    const susp = await publishedTenant();
    const gone = await publishedTenant();
    await prisma.tenant.update({ where: { id: susp.tenant.id }, data: { status: 'SUSPENDED' } });
    await prisma.tenant.update({ where: { id: gone.tenant.id }, data: { status: 'PENDING_DELETION' } });
    const calls: Call[] = [];
    await dispatchTenantJobs({ jobs: ['reconcile-payments'], fetchImpl: fakeFetch(() => ({ status: 200 }), calls) });
    expect(calls.map((c) => new URL(c.url).hostname).sort()).toEqual([live.host, susp.host].sort());
  });

  it('la tarea de salud guarda el estado del cliente y detecta deriva de esquema', async () => {
    const t = await publishedTenant();
    await prisma.subscription.update({ where: { id: t.subscription.id }, data: { schemaVersion: '20261008213000_contact_inbox' } });
    const detail = {
      status: 'ok', version: 'abc1234', platform: true, tenantId: t.tenant.id,
      db: { ok: true, latencyMs: 4 },
      schema: { applied: '20261009090000_reconcile_queue', expected: '20261009090000_reconcile_queue', minRequired: '20261009090000_reconcile_queue', upToDate: true },
      onboarding: { complete: false, missing: ['privacy_policy'] },
    };
    await dispatchTenantJobs({ jobs: ['health'], fetchImpl: fakeFetch(() => ({ status: 200, body: detail })) });
    const h = await prisma.tenantHealth.findUniqueOrThrow({ where: { subscriptionId: t.subscription.id } });
    expect(h).toMatchObject({ ok: false, status: 'degraded', dbOk: true, schemaUpToDate: true, onboardingComplete: false, onboardingMissing: ['privacy_policy'], version: 'abc1234' });
    expect(h.error).toMatch(/Deriva/);
    expect(h.error).toMatch(/privacy_policy/);

    // Lote 22: la salud se repite a las 12 h (antes, a los 5 min): el segundo sondeo se hace 13 h después.
    await dispatchTenantJobs({ jobs: ['health'], now: () => Date.now() + 13 * 3_600_000, fetchImpl: fakeFetch(() => ({ status: 503, body: { status: 'error' } })) });
    expect((await prisma.tenantHealth.findUniqueOrThrow({ where: { subscriptionId: t.subscription.id } })).status).toBe('unreachable');
  });

  it('H-043: la BD por detrás del registro (tras un PITR) se guarda como «blocked», no como «degraded»', async () => {
    const t = await publishedTenant();
    await prisma.subscription.update({ where: { id: t.subscription.id }, data: { schemaVersion: '20261009090000_reconcile_queue' } });
    const detail = {
      status: 'ok', version: 'abc1234', platform: true, tenantId: t.tenant.id, serving: true,
      db: { ok: true, latencyMs: 4 },
      schema: { applied: '20261008213000_contact_inbox', expected: '20261009090000_reconcile_queue', minRequired: '20261009090000_reconcile_queue', upToDate: false },
      onboarding: { complete: true, missing: [] },
    };
    await dispatchTenantJobs({ jobs: ['health'], fetchImpl: fakeFetch(() => ({ status: 200, body: detail })) });
    const h = await prisma.tenantHealth.findUniqueOrThrow({ where: { subscriptionId: t.subscription.id } });
    expect(h.status).toBe('blocked');
    expect(h.ok).toBe(false);
    expect(h.error).toMatch(/POR DETRÁS/);
  });

  it('NO lanza una llamada que podría acabar pasado el presupuesto (la función moriría sin anotar el estado)', async () => {
    await publishedTenant();
    const calls: Call[] = [];
    // presupuesto 10 s y llamadas de hasta 20 s: ni siquiera cabe la primera.
    const out = await dispatchTenantJobs({ jobs: ['reconcile-payments'], budgetMs: 10_000, callTimeoutMs: 20_000, fetchImpl: fakeFetch(() => ({ status: 200 }), calls) });
    expect(out).toMatchObject({ due: 1, ran: 0, deferred: 1 });
    expect(calls).toHaveLength(0);
  });

  it('un cliente con salud «blocked» (la puerta de esquema lo corta) cuenta como que falla', async () => {
    const t = await publishedTenant();
    const detail = {
      status: 'degraded', version: 'dev', platform: true, tenantId: t.tenant.id, serving: false,
      db: { ok: true, latencyMs: 2 },
      schema: { applied: '20261009090000_reconcile_queue', expected: '20261009090000_reconcile_queue', minRequired: '20261009090000_reconcile_queue', upToDate: true },
      onboarding: { complete: true, missing: [] },
    };
    await dispatchTenantJobs({ jobs: ['health'], fetchImpl: fakeFetch(() => ({ status: 200, body: detail })) });
    const h = await prisma.tenantHealth.findUniqueOrThrow({ where: { subscriptionId: t.subscription.id } });
    expect(h).toMatchObject({ ok: false, status: 'blocked' });
    expect(h.error).toMatch(/NO está sirviendo/);
    const { healthOverview } = await import('@/lib/queries');
    expect((await healthOverview()).find((r) => r.tenantId === t.tenant.id)!.level).toBe('bad');
  });

  it('en producción el secreto nunca viaja por http', async () => {
    const { tenantUrl } = await import('@/lib/services/tenant-calls');
    const saved = { env: process.env.NODE_ENV, tpl: process.env.TENANT_URL_TEMPLATE };
    (process.env as Record<string, string>).NODE_ENV = 'production';
    process.env.TENANT_URL_TEMPLATE = 'http://{host}:9999';
    expect(() => tenantUrl('a.es', '/x')).toThrow(/https/);
    process.env.TENANT_URL_TEMPLATE = 'https://{host}';
    expect(tenantUrl('a.es', '/x')).toBe('https://a.es/x');
    (process.env as Record<string, string>).NODE_ENV = saved.env!;
    process.env.TENANT_URL_TEMPLATE = saved.tpl!;
  });

  it('rechaza una tarea desconocida', async () => {
    await expect(dispatchTenantJobs({ jobs: ['borrar-todo'] })).rejects.toThrow(/desconocida/);
  });
});
