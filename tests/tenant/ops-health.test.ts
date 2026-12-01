import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveCronSecret, generateMasterKey, parseMasterKey } from '@grailla/contracts';
import { disconnectAllTenantClients } from '@/lib/tenant/db';
import { latestMigrationOnDisk } from '../helpers/migrations';
import { enablePlatformEnv } from '../helpers/platform';
import { TEST_TENANT_IDS, disconnectTenantClients, ensureTenantDatabases, resetTenantDatabase, tenantClient, withTenantForTest } from '../helpers/tenant-dbs';
import { EMAIL_MAX_ATTEMPTS, EMAIL_WINDOW_MS } from '@/lib/email-delivery';
import { OPS_CACHE_MS, OPS_RECONCILE_KEY, OPS_STATEMENT_TIMEOUT_MS, PENDING_OVER_MS, RECONCILE_PASS_EVERY_MS, collectOps, collectOpsCached, parseReconcileSummary, resetOpsCacheForTests } from '@/lib/ops-health';
import { CHECKOUT_RELEASE_AFTER_MS } from '@/lib/checkout-hold';
import * as emailDelivery from '@/lib/email-delivery';

/* P0-07: el productor del bloque `ops` de /api/health, con la BD real del cliente A. Valores con datos sembrados, parcial si falla una consulta,
 * tope de tiempo, sin datos personales y solo con el secreto de cron del cliente. */

const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
let env: ReturnType<typeof enablePlatformEnv>;
let cronMaster: string;
let route: typeof import('@/app/api/health/route');
let n = 0;

const db = () => tenantClient('a');
const call = (secret: string | null) => new Request('http://localhost/api/health', { headers: secret === null ? {} : { Authorization: `Bearer ${secret}` } });
const health = async (secret: string | null) => {
  const s = secret === 'valid' ? await deriveCronSecret(parseMasterKey(cronMaster), TEST_TENANT_IDS.a) : secret;
  return withTenantForTest('a', () => route.GET(call(s)));
};
const ops = () => withTenantForTest('a', () => collectOps());

let eventId: string;
async function order(over: { status?: 'PENDING' | 'COMPLETED'; provider?: string | null; paymentId?: string | null; createdAgoMs?: number; attempts?: number; sent?: boolean; channel?: string; touchedAgoMs?: number }) {
  const o = await db().order.create({
    data: {
      eventId, buyerName: 'Persona Privada', buyerLastName: 'Apellido', buyerEmail: `privado-${n++}@datos-personales.es`, totalAmount: 10, status: over.status ?? 'COMPLETED',
      paymentProvider: over.provider === undefined ? null : over.provider, paymentId: over.paymentId === undefined ? null : over.paymentId, channel: over.channel ?? 'ONLINE',
      emailAttempts: over.attempts ?? 0, emailSentAt: over.sent ? new Date() : null, createdAt: ago(over.createdAgoMs ?? 60 * MIN),
    },
  });
  if (over.touchedAgoMs !== undefined) await db().$executeRaw`UPDATE "Order" SET "updatedAt" = ${ago(over.touchedAgoMs)} WHERE "id" = ${o.id}`;
  return o;
}
async function shop(over: { status?: 'PENDING' | 'PAID'; provider?: string | null; paymentId?: string | null; createdAgoMs?: number; due?: boolean; tries?: number; sent?: boolean; markerAgoMs?: number }) {
  const o = await db().shopOrder.create({
    data: {
      buyerName: 'Cliente Privado', buyerEmail: `tienda-privada-${n++}@datos-personales.es`, shippingAddress: 'Calle Secreta 1', shippingCity: 'Ciudad', shippingZip: '28001', totalAmount: 10,
      status: over.status ?? 'PAID', paymentProvider: over.provider === undefined ? null : over.provider, paymentId: over.paymentId === undefined ? null : over.paymentId, createdAt: ago(over.createdAgoMs ?? 60 * MIN),
    },
  });
  const at = ago(over.markerAgoMs ?? 30 * MIN);
  const rows = [
    ...(over.due === false ? [] : [{ id: `email:shop:${o.id}:due`, processedAt: at }]),
    ...Array.from({ length: over.tries ?? 0 }, (_, i) => ({ id: `email:shop:${o.id}:try:${i + 1}`, processedAt: at })),
    ...(over.sent ? [{ id: `email:shop:${o.id}`, processedAt: at }] : []),
  ];
  if (rows.length) await db().processedWebhookEvent.createMany({ data: rows });
  return o;
}

beforeAll(async () => {
  await ensureTenantDatabases();
  route = await import('@/app/api/health/route');
}, 180_000);
beforeEach(async () => {
  resetOpsCacheForTests(); // H-119: /api/health reutiliza el bloque 30 s; cada prueba parte de cero
  cronMaster = generateMasterKey();
  env = enablePlatformEnv({ PLATFORM_CRON_MASTER: cronMaster, CRON_SECRET: 'global-de-tests', VERCEL_GIT_COMMIT_SHA: 'abcdef1234567890' });
  vi.stubEnv('FRONT_SCHEMA_EXPECTED', latestMigrationOnDisk());
  await resetTenantDatabase('a');
  for (const [key, value] of [['admin_email', 'duena@cliente.es'], ['legal_notice', 'a'], ['privacy_policy', 'b'], ['cookies_policy', 'c']]) await db().appConfig.create({ data: { key, value } });
  await db().appConfig.create({ data: { key: 'platform_tenant_id', value: TEST_TENANT_IDS.a, group: 'platform' } }); // el panel siembra siempre la marca (H-197: sin ella un cliente nuevo sale degradado)
  eventId = (await db().event.create({ data: { name: 'Evento ops', slug: 'evento-ops', venue: 'Sala', city: 'Madrid', date: new Date(Date.now() + 5 * 86_400_000), maxCapacity: 100, status: 'PUBLISHED' } })).id;
});
afterEach(() => env.restore());
afterAll(async () => {
  await disconnectAllTenantClients();
  await disconnectTenantClients();
});

describe('bloque `ops` de /api/health', () => {
  it('BD sin pedidos: ceros, sin pendiente más antiguo y sin pasada del cron', async () => {
    expect(await ops()).toEqual({ generatedAt: expect.any(String), pendingOldestMinutes: null, pendingOver20min: 0, emailsUnsent: 0, emailsFailed: 0, reconcile: null, gateway: null, sales: { orders15min: 0, waitingRoom: 0 }, obligations: { ticketOrdersPending: 0, futureEventsWithTickets: 0, cancelledEventsWithTickets: 0, shopOrdersPending: 0, shopOrdersToShip: 0 } });
  });

  it('`sales` (P1-22): pedidos de entradas Y de tienda de los últimos 15 min, y solo turnos de la sala de espera VIVOS (no filas viejas ni terminadas)', async () => {
    await order({ createdAgoMs: 2 * MIN });
    await order({ status: 'PENDING', provider: 'stripe', paymentId: 'cs_s1', createdAgoMs: 14 * MIN });
    await order({ createdAgoMs: 16 * MIN }); // fuera de la ventana
    await shop({ createdAgoMs: 3 * MIN }); // un lanzamiento de la tienda también es una venta
    await shop({ createdAgoMs: 20 * MIN }); // fuera de la ventana
    const queue = (status: 'WAITING' | 'ADMITTED' | 'COMPLETED' | 'EXPIRED', extra: { expiresAt?: Date; joinedAt?: Date } = {}) =>
      db().waitingRoomEntry.create({ data: { eventId, token: `tok-${n++}`, status, ...extra } });
    await queue('WAITING'); // acaba de entrar: vivo
    await queue('ADMITTED', { expiresAt: new Date(Date.now() + 5 * MIN) }); // turno vigente: vivo
    await queue('ADMITTED', { expiresAt: new Date(Date.now() - MIN) }); // caducó y nadie lo ha barrido: NO cuenta
    await queue('WAITING', { joinedAt: ago(4 * 60 * MIN) }); // pestaña cerrada hace horas: NO cuenta
    await queue('COMPLETED'); // ya compró: no ocupa
    await queue('EXPIRED'); // caducado: no ocupa
    expect((await ops())!.sales).toEqual({ orders15min: 3, waitingRoom: 2 });
  });

  // H-182 (fase 5): `sales.waitingRoom` contaba los WAITING que entraron hace menos de 3 h SIN mirar el latido: tras un lanzamiento con miles de pestañas cerradas y sin más
  // tráfico en la cola (quien la barre es el propio tráfico) esas filas muertas seguían contando como «venta en marcha», y con la guardia de ventas en fallo-cerrado el runner del
  // panel dejaba las migraciones en SKIPPED hasta 3 h. Un turno vivo es el que ha sondeado hace poco (`liveWaitingWhere`).
  it('`sales.waitingRoom` cuenta solo a quien sigue sondeando: una pestaña cerrada hace 10 min ya no es «venta en marcha»', async () => {
    const queue = (extra: { joinedAt: Date; lastSeenAt?: Date | null }) => db().waitingRoomEntry.create({ data: { eventId, token: `tok-${n++}`, status: 'WAITING', ...extra } });
    await queue({ joinedAt: ago(10 * MIN), lastSeenAt: ago(10 * MIN) }); // abandonó hace 10 min: NO cuenta
    await queue({ joinedAt: ago(10 * MIN), lastSeenAt: null }); // entró hace 10 min y nunca sondeó: NO cuenta
    await queue({ joinedAt: ago(10 * MIN), lastSeenAt: ago(30_000) }); // lleva 10 min esperando y sondeó hace 30 s: vivo
    await queue({ joinedAt: ago(30_000), lastSeenAt: null }); // acaba de entrar (aún sin sondeo): vivo
    expect((await ops())?.sales?.waitingRoom).toBe(2);
  });

  it('`obligations` (P1-20): cuenta lo que impide apagar un módulo, y no cuenta lo viejo, lo ya enviado ni los eventos pasados o sin entradas', async () => {
    // Entradas: pedidos PENDING de las últimas 24 h (uno viejo = pago abandonado, no cuenta) y eventos por venir con entradas válidas.
    await order({ status: 'PENDING', createdAgoMs: 3 * 60 * MIN });
    await order({ status: 'PENDING', createdAgoMs: 30 * 60 * MIN }); // más de 24 h y sin pago real: un carrito abandonado, no cuenta
    await order({ status: 'PENDING', provider: 'stripe', paymentId: 'cs_viejo', createdAgoMs: 30 * 60 * MIN }); // más de 24 h PERO con pago real: un cobro sin pedido confirmado, cuenta
    await order({ status: 'PENDING', provider: 'mock', paymentId: 'mock_1', createdAgoMs: 30 * 60 * MIN }); // pasarela simulada: no cuenta
    await order({ status: 'COMPLETED' }); // ya pagado: no es obligación de «pendiente»
    const ticket = async (event: string, status: 'VALID' | 'CANCELLED') => {
      const o = await order({});
      await db().ticket.create({ data: { orderId: o.id, eventId: event, qrCode: `qr-${n++}`, holderName: 'Asistente', status } });
    };
    await ticket(eventId, 'VALID'); // evento publicado, futuro, con una entrada válida → cuenta 1
    await ticket(eventId, 'VALID'); // otra entrada del mismo evento: sigue siendo 1 evento
    const other = (slug: string, date: Date, status: 'PUBLISHED' | 'FINISHED' | 'CANCELLED') => db().event.create({ data: { name: slug, slug, venue: 'Sala', city: 'Madrid', date, maxCapacity: 10, status } });
    const past = await other('evento-pasado', new Date(Date.now() - 3 * 86_400_000), 'PUBLISHED');
    await ticket(past.id, 'VALID'); // ya pasó
    const ongoing = await other('evento-esta-noche', new Date(Date.now() - 2 * 60 * MIN), 'PUBLISHED');
    await ticket(ongoing.id, 'VALID'); // empezó hace 2 h: la noche sigue → cuenta
    const cancelledOnly = await other('evento-sin-validas', new Date(Date.now() + 86_400_000), 'PUBLISHED');
    await ticket(cancelledOnly.id, 'CANCELLED'); // sin entradas válidas
    const finished = await other('evento-terminado', new Date(Date.now() + 86_400_000), 'FINISHED');
    await ticket(finished.id, 'VALID'); // terminado: no es una obligación
    const cancelled = await other('evento-cancelado', new Date(Date.now() - 10 * 86_400_000), 'CANCELLED');
    await ticket(cancelled.id, 'VALID'); // cancelado con una entrada aún válida = reembolso sin terminar, sea cual sea la fecha
    const cancelledDone = await other('evento-cancelado-ok', new Date(Date.now() + 86_400_000), 'CANCELLED');
    await ticket(cancelledDone.id, 'CANCELLED'); // cancelado y ya reembolsado: no cuenta
    // Tienda: PENDING de las últimas 24 h; PAID y PROCESSING sin enviar (SHIPPED no).
    await shop({ status: 'PENDING', createdAgoMs: 5 * MIN });
    await shop({ status: 'PENDING', createdAgoMs: 30 * 60 * MIN }); // viejo y sin pago real: no cuenta
    await shop({ status: 'PENDING', provider: 'sumup', paymentId: 'co_viejo', createdAgoMs: 30 * 60 * MIN }); // viejo con pago real: cuenta
    await shop({ status: 'PAID' });
    await db().shopOrder.updateMany({ where: { id: (await shop({ status: 'PAID' })).id }, data: { status: 'PROCESSING' } });
    await db().shopOrder.updateMany({ where: { id: (await shop({ status: 'PAID' })).id }, data: { status: 'SHIPPED' } });
    expect((await ops())!.obligations).toEqual({ ticketOrdersPending: 2, futureEventsWithTickets: 2, cancelledEventsWithTickets: 1, shopOrdersPending: 2, shopOrdersToShip: 2 });
  });

  // H-115: el sistema no libera un pedido hasta CHECKOUT_RELEASE_AFTER_MS (40 min). Un abandono normal (sin webhook en SumUp) NO es una señal: ni
  // cuenta como pendiente ni mueve «el más antiguo», que es lo que el panel convierte en alerta CRÍTICA de dinero.
  it('un pedido pendiente dentro del plazo de liberación (abandono normal) no cuenta ni mueve el «más antiguo»', async () => {
    await order({ status: 'PENDING', provider: 'sumup', paymentId: 'cs_abandono', createdAgoMs: 35 * MIN });
    await shop({ status: 'PENDING', provider: 'stripe', paymentId: 'cs_abandono_t', createdAgoMs: 39 * MIN, due: false });
    const block = (await ops())!;
    expect(block.pendingOver20min).toBe(0);
    expect(block.pendingOldestMinutes).toBeNull();
  });

  // Lote 22: la conciliación (que es quien libera) corre cada hora para no tener Neon encendido las 24 h. Un abandono normal espera por tanto hasta la liberación (40 min)
  // MÁS una pasada (60 min): hasta 100 min. Con el umbral de antes (45 min) cada abandono salía como «pedido pendiente fuera de plazo» al muestrear la salud.
  it('un abandono que espera a la siguiente pasada horaria (hasta 40 + 60 min) todavía no es una señal', async () => {
    await order({ status: 'PENDING', provider: 'sumup', paymentId: 'cs_espera_pasada', createdAgoMs: 100 * MIN });
    const block = (await ops())!;
    expect(block.pendingOver20min).toBe(0);
    expect(block.pendingOldestMinutes).toBeNull();
  });

  it('el umbral es la liberación más UNA pasada de la conciliación, con 5 min de margen', () => {
    expect(RECONCILE_PASS_EVERY_MS).toBe(60 * MIN);
    expect(PENDING_OVER_MS).toBe(CHECKOUT_RELEASE_AFTER_MS + RECONCILE_PASS_EVERY_MS + 5 * MIN);
  });

  it('pasado el plazo (más de 105 min sin liberar: la liberación y una pasada completa) sí es una señal', async () => {
    await order({ status: 'PENDING', provider: 'sumup', paymentId: 'cs_atascado', createdAgoMs: 106 * MIN });
    const block = (await ops())!;
    expect(block.pendingOver20min).toBe(1);
    expect(block.pendingOldestMinutes).toBe(106);
  });

  it('valores correctos con datos sembrados (pendientes con pago real, emails sin enviar y fallidos de entradas y tienda, resumen del cron)', async () => {
    // Pendientes: solo cuentan los que tienen paymentId de una pasarela REAL (no la simulada) y siguen PENDING.
    await order({ status: 'PENDING', provider: 'stripe', paymentId: 'cs_1', createdAgoMs: 110 * MIN });
    await order({ status: 'PENDING', provider: 'sumup', paymentId: 'cs_2', createdAgoMs: 10 * MIN });
    await shop({ status: 'PENDING', provider: 'stripe', paymentId: 'cs_3', createdAgoMs: 130 * MIN, due: false });
    await order({ status: 'PENDING', provider: 'mock', paymentId: 'mock_1', createdAgoMs: 500 * MIN }); // simulada: no cuenta
    await order({ status: 'PENDING', provider: null, paymentId: null, createdAgoMs: 500 * MIN }); // nunca llegó a la pasarela: no cuenta
    await order({ status: 'COMPLETED', provider: 'stripe', paymentId: 'cs_4', createdAgoMs: 500 * MIN }); // ya pagado: no cuenta
    // Emails de entradas.
    await order({ touchedAgoMs: 20 * MIN }); // sin intentos y >10 min → sin enviar
    await order({ attempts: 1, touchedAgoMs: 1 * MIN }); // ya falló una vez → sin enviar
    await order({ touchedAgoMs: 2 * MIN }); // sin intentos y reciente → aún no cuenta
    await order({ attempts: EMAIL_MAX_ATTEMPTS, touchedAgoMs: 100 * MIN }); // agotado
    await order({ sent: true, touchedAgoMs: 100 * MIN }); // enviado
    await order({ channel: 'TAQUILLA', touchedAgoMs: 100 * MIN }); // la taquilla no envía email
    await order({ touchedAgoMs: EMAIL_WINDOW_MS + 60 * MIN }); // demasiado antiguo
    // Emails de la tienda (marcadores).
    await shop({ tries: 1 }); // pagado, falló una vez → sin enviar
    await shop({ tries: EMAIL_MAX_ATTEMPTS }); // agotado
    await shop({ tries: 1, sent: true }); // enviado
    await shop({ due: false }); // anterior al seguimiento: sin rastro, no cuenta
    // Resumen del cron.
    const lastRunAt = ago(3 * MIN).toISOString();
    await db().appConfig.create({ data: { key: OPS_RECONCILE_KEY, value: JSON.stringify({ lastRunAt, errors: 2, unknown: 1, processing: 3, stuckOver24h: 4 }) } });

    const block = (await ops())!;
    expect(Object.keys(block).sort()).toEqual(['emailsFailed', 'emailsUnsent', 'gateway', 'generatedAt', 'obligations', 'pendingOldestMinutes', 'pendingOver20min', 'reconcile', 'sales']);
    expect(block.pendingOldestMinutes).toBe(130); // el PENDING de tienda de hace 130 min
    expect(block.pendingOver20min).toBe(2); // los de 110 y 130 min (el de 10 min sigue dentro de su plazo)
    expect(block.emailsUnsent).toBe(3); // 2 de entradas + 1 de tienda
    expect(block.emailsFailed).toBe(2); // 1 de entradas + 1 de tienda
    expect(block.reconcile).toEqual({ lastRunAt, errors: 2, unknown: 1, processing: 3, stuckOver24h: 4 });
    expect(Math.abs(Date.parse(block.generatedAt) - Date.now())).toBeLessThan(5_000);
    expect(new Date(block.generatedAt).toISOString()).toBe(block.generatedAt);
  });

  it('SIN datos personales ni ids de pedido: solo recuentos y minutos', async () => {
    const o = await order({ status: 'PENDING', provider: 'stripe', paymentId: 'cs_secreto_123', createdAgoMs: 60 * MIN });
    const s = await shop({ tries: 1 });
    await order({ attempts: EMAIL_MAX_ATTEMPTS });
    const json = JSON.stringify(await ops());
    for (const forbidden of ['privado', 'datos-personales', 'Persona', 'Apellido', 'Cliente Privado', 'Calle Secreta', 'cs_secreto_123', o.id, s.id, 'stripe']) expect(json, forbidden).not.toContain(forbidden);
    const res = await health('valid');
    const text = JSON.stringify((await res.json()).ops);
    for (const forbidden of ['privado', 'datos-personales', 'cs_secreto_123', o.id, s.id]) expect(text, forbidden).not.toContain(forbidden);
  });

  it('el resumen del cron inválido, ausente o corrupto sale como null (nunca se propaga el texto guardado)', async () => {
    expect(parseReconcileSummary(null)).toBeNull();
    expect(parseReconcileSummary('no es json <script>')).toBeNull();
    expect(parseReconcileSummary(JSON.stringify({ lastRunAt: 'x', errors: 'muchos', unknown: 0, processing: 0, stuckOver24h: 0 }))).toBeNull();
    expect(parseReconcileSummary(JSON.stringify({ lastRunAt: 'no-fecha', errors: 1, unknown: 0, processing: 0, stuckOver24h: 0 }))).toEqual({ lastRunAt: null, errors: 1, unknown: 0, processing: 0, stuckOver24h: 0 });
    await db().appConfig.create({ data: { key: OPS_RECONCILE_KEY, value: '{"lastRunAt": "<b>x</b>", "errors": -5}' } });
    expect((await ops())!.reconcile).toBeNull();
  });

  describe('a prueba de fallos', () => {
    async function withRenamedTables<T>(tables: string[], fn: () => Promise<T>): Promise<T> {
      for (const t of tables) await db().$executeRawUnsafe(`ALTER TABLE "${t}" RENAME TO "${t}_roto"`);
      try {
        return await fn();
      } finally {
        for (const t of tables) await db().$executeRawUnsafe(`ALTER TABLE "${t}_roto" RENAME TO "${t}"`);
      }
    }

    it('si falla UNA consulta, `ops` sale parcial (ese campo null) y el resto sigue; el health NO falla', async () => {
      await order({ status: 'PENDING', provider: 'stripe', paymentId: 'cs_1', createdAgoMs: 120 * MIN }); // pasado el umbral (liberación + una pasada horaria, 105 min)
      await db().appConfig.create({ data: { key: OPS_RECONCILE_KEY, value: JSON.stringify({ lastRunAt: ago(MIN).toISOString(), errors: 0, unknown: 0, processing: 0, stuckOver24h: 0 }) } });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await withRenamedTables(['ShopOrder'], async () => {
        const block = (await ops())!;
        // Las dos medidas que leen la tabla de tienda y la de emails (que también la lee) quedan en null; el resumen del cron sigue.
        expect(block.pendingOldestMinutes).toBeNull();
        expect(block.pendingOver20min).toBeNull();
        expect(block.emailsUnsent).toBeNull();
        expect(block.emailsFailed).toBeNull();
        expect(block.reconcile).toMatchObject({ errors: 0 });
        const res = await health('valid');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.status).toBe('ok');
        expect(body.db.ok).toBe(true);
        expect(body.ops).toMatchObject({ pendingOver20min: null, reconcile: { errors: 0 } });
      });
      // Restablecida la tabla, todo vuelve.
      expect((await ops())!.pendingOver20min).toBe(1);
    });

    it('si falla TODO lo que se mide, `ops` es null y el health sigue respondiendo con el resto de campos', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await withRenamedTables(['Order', 'ShopOrder', 'AppConfig', 'ProcessedWebhookEvent'], async () => {
        expect(await ops()).toBeNull();
      });
    });

    it('tiene un tope de tiempo: con la tabla de pedidos bloqueada, el bloque llega a tiempo y lo que lee `Order` sale null (nunca cuelga el health)', async () => {
      await db().appConfig.create({ data: { key: OPS_RECONCILE_KEY, value: JSON.stringify({ lastRunAt: ago(MIN).toISOString(), errors: 0, unknown: 0, processing: 0, stuckOver24h: 0 }) } });
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const lockedP = new Promise<void>((r) => (locked = r));
      const blocker = db().$transaction(async (tx) => {
        await tx.$executeRawUnsafe('LOCK TABLE "Order" IN ACCESS EXCLUSIVE MODE');
        locked();
        await held;
      }, { timeout: 15_000 });
      await lockedP;
      try {
        const t0 = Date.now();
        const block = await withTenantForTest('a', () => collectOps(Date.now(), 400));
        expect(Date.now() - t0).toBeLessThan(1500); // sin el tope esperaría al bloqueo (varios segundos)
        // Con el pool ocupado por las consultas bloqueadas puede que ni el resumen del cron haya cabido (entonces todo es null); si cabe, el resto sigue.
        if (block) {
          expect(block.pendingOldestMinutes).toBeNull();
          expect(block.emailsUnsent).toBeNull();
        }
      } finally {
        release();
        await blocker;
      }
    });
  });

  describe('H-119: coste del bloque en plena venta', () => {
    afterEach(() => vi.restoreAllMocks());

    it('cada medida corre dentro de una transacción con `statement_timeout` (y la de emails también)', async () => {
      const seen: string[] = [];
      const real = emailDelivery.countEmailBacklog;
      vi.spyOn(emailDelivery, 'countEmailBacklog').mockImplementation(async (kind, opts) => {
        const rows = await opts!.client!.$queryRaw<{ statement_timeout: string }[]>`SHOW statement_timeout`;
        seen.push(rows[0].statement_timeout);
        return real(kind, opts);
      });
      await ops();
      expect(seen).toEqual([`${OPS_STATEMENT_TIMEOUT_MS / 1000}s`, `${OPS_STATEMENT_TIMEOUT_MS / 1000}s`]);
    });

    it('una consulta lenta se CORTA en el servidor al llegar el tope: solo esa medida queda null y el resto del bloque sigue', async () => {
      vi.spyOn(emailDelivery, 'countEmailBacklog').mockImplementation(async (_kind, opts) => {
        await opts!.client!.$queryRaw`SELECT pg_sleep(10)`;
        return { unsent: 1, failed: 1 };
      });
      const t0 = Date.now();
      const block = await withTenantForTest('a', () => collectOps(Date.now(), 8000));
      expect(Date.now() - t0).toBeLessThan(OPS_STATEMENT_TIMEOUT_MS + 2500); // sin el tope serían 10 s
      expect(block).toMatchObject({ emailsUnsent: null, emailsFailed: null, pendingOver20min: 0, sales: { orders15min: 0, waitingRoom: 0 } });
    });

    it('las medidas van en SERIE: nunca hay dos a la vez (como mucho una conexión del pool)', async () => {
      let active = 0;
      let max = 0;
      const real = emailDelivery.countEmailBacklog;
      vi.spyOn(emailDelivery, 'countEmailBacklog').mockImplementation(async (kind, opts) => {
        active += 1;
        max = Math.max(max, active);
        await new Promise((r) => setTimeout(r, 30));
        try {
          return await real(kind, opts);
        } finally {
          active -= 1;
        }
      });
      await ops();
      expect(max).toBe(1);
    });

    it('la caché reutiliza el bloque durante OPS_CACHE_MS, calcula una vez aunque lleguen varias a la vez, y no guarda un resultado null', async () => {
      const spy = vi.spyOn(emailDelivery, 'countEmailBacklog');
      const t = Date.now();
      const [a, b] = await withTenantForTest('a', () => Promise.all([collectOpsCached(t), collectOpsCached(t + 1000)]));
      expect(a).toBe(b); // misma promesa resuelta: una sola pasada
      expect(spy).toHaveBeenCalledTimes(2); // entradas + tienda, una vez
      await withTenantForTest('a', () => collectOpsCached(t + OPS_CACHE_MS - 1));
      expect(spy).toHaveBeenCalledTimes(2); // aún dentro de la caché
      await withTenantForTest('a', () => collectOpsCached(t + OPS_CACHE_MS));
      expect(spy).toHaveBeenCalledTimes(4); // caducada: se recalcula

      resetOpsCacheForTests();
      spy.mockClear();
      spy.mockRejectedValue(new Error('BD caída')); // todas las medidas de emails fallan; el resto se recoge igual (no es null)
      const partial = await withTenantForTest('a', () => collectOpsCached(t));
      expect(partial).not.toBeNull();
      expect(partial!.emailsUnsent).toBeNull();
    });

    it('un resultado null (no se pudo recoger NADA) NO se guarda en la caché: la siguiente llamada lo reintenta; uno bueno sí se guarda', async () => {
      const good = { generatedAt: new Date().toISOString(), pendingOldestMinutes: null, pendingOver20min: 0, emailsUnsent: 0, emailsFailed: 0, reconcile: null, gateway: null, sales: null, obligations: null };
      let calls = 0;
      const collect = async () => {
        calls += 1;
        return calls === 1 ? null : good;
      };
      const t = Date.now();
      await withTenantForTest('a', async () => {
        expect(await collectOpsCached(t, collect)).toBeNull();
        expect(await collectOpsCached(t + 1000, collect)).toEqual(good); // la primera no se guardó: se recalcula
        expect(await collectOpsCached(t + 2000, collect)).toEqual(good); // la buena sí
      });
      expect(calls).toBe(2);
    });

    it('la caché es POR CLIENTE: lo que se calculó para A no se sirve a B', async () => {
      const spy = vi.spyOn(emailDelivery, 'countEmailBacklog');
      const t = Date.now();
      await withTenantForTest('a', () => collectOpsCached(t));
      await withTenantForTest('b', () => collectOpsCached(t));
      expect(spy).toHaveBeenCalledTimes(4);
    });

    it('/api/health usa la caché: dos sondeos seguidos con un pedido nuevo en medio ven lo mismo', async () => {
      const first = await (await health('valid')).json();
      await order({ status: 'PENDING', provider: 'sumup', paymentId: 'cs_cache_1', createdAgoMs: 120 * MIN });
      const second = await (await health('valid')).json();
      expect(second.ops.pendingOver20min).toBe(first.ops.pendingOver20min);
      resetOpsCacheForTests();
      expect((await (await health('valid')).json()).ops.pendingOver20min).toBe(first.ops.pendingOver20min + 1);
    });
  });

  describe('autenticación: `ops` solo sale con el secreto de cron del cliente', () => {
    it('la respuesta pública sigue siendo {status} a secas, con o sin datos', async () => {
      await order({ attempts: EMAIL_MAX_ATTEMPTS });
      const res = await health(null);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'ok' });
      expect(await (await health('secreto-incorrecto')).json()).toEqual({ status: 'ok' });
      expect(await (await withTenantForTest('b', async () => route.GET(call(await deriveCronSecret(parseMasterKey(cronMaster), TEST_TENANT_IDS.a))))).json()).toEqual({ status: 'ok' });
    });

    it('con el secreto del cliente: el bloque con la forma exacta y los campos de siempre intactos', async () => {
      await order({ attempts: EMAIL_MAX_ATTEMPTS });
      const body = await (await health('valid')).json();
      expect(Object.keys(body).sort()).toEqual(['db', 'onboarding', 'ops', 'platform', 'schema', 'serving', 'status', 'tenantId', 'tenantMarker', 'tenantMarkerState', 'version']);
      expect(body.ops).toEqual({ generatedAt: expect.any(String), pendingOldestMinutes: null, pendingOver20min: 0, emailsUnsent: 0, emailsFailed: 1, reconcile: null, gateway: null, sales: { orders15min: 0, waitingRoom: 0 }, obligations: { ticketOrdersPending: 0, futureEventsWithTickets: 0, cancelledEventsWithTickets: 0, shopOrdersPending: 0, shopOrdersToShip: 0 } });
      expect(body.status).toBe('ok');
    });

    it('con la BD de OTRO cliente (marca distinta) no se lee nada de negocio: ops null', async () => {
      await db().appConfig.update({ where: { key: 'platform_tenant_id' }, data: { value: TEST_TENANT_IDS.b } });
      await order({ attempts: EMAIL_MAX_ATTEMPTS });
      const res = await health('valid');
      expect(res.status).toBe(503);
      expect((await res.json()).ops).toBeNull();
    });
  });
});
