const test = require('node:test');
const assert = require('node:assert');
const { setupEnv, start, customer } = require('./helpers');

setupEnv({
  PAYMENT_PROVIDER: 'mock', SHIPPING_PROVIDER: 'bosta', BOSTA_MODE: 'delivery', BOSTA_API_KEY: 'bosta_test_key',
  BOSTA_WEBHOOK_SECRET: 'hook-secret', BASE_URL: 'https://shop.example',
});
const app = require('../server');
const locations = require('../data/bosta-locations.json').cities;

// Simulated Bosta: records created shipments; can be told to fail once.
const realFetch = global.fetch;
const created = [];
let failNext = false;
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('https://app.bosta.co/api/v2/deliveries')) {
    if (failNext) { failNext = false; return new Response(JSON.stringify({ success: false, message: 'City Not Found', errorCode: 3001 }), { status: 400 }); }
    created.push({ url: u, headers: opts.headers, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ success: true, data: { _id: 'bosta_' + created.length, trackingNumber: 70000000 + created.length } }));
  }
  if (u.startsWith('https://app.bosta.co/')) return new Response('offline in tests', { status: 503 });
  return realFetch(url, opts);
};
const settle = () => Promise.all([...app.emailJobs]);

const cairo = locations.find((c) => c.name === 'Cairo');
const zone = cairo.zones.find((z) => z.districts.length > 1);
const address = { cityId: cairo.id, zoneId: zone.id, districtId: zone.districts[0].id, firstLine: '12 شارع التحرير', buildingNumber: '12', floor: '3', apartment: '7' };

test('printed copies shipped with Bosta (delivery mode: books kept by us)', async (t) => {
  const { server, req } = await start(app);
  t.after(() => server.close());
  const buy = (items, shipping, promoCode) => req('POST', '/api/checkout', { items, promoCode, customer, shipping });
  const link = (c) => { const l = new URL(c.json.orderLink, 'http://x'); return { id: l.searchParams.get('id'), tok: l.searchParams.get('t') }; };

  await t.test('pricing: printed price, bundles per format, nested bundles', async () => {
    let q = (await req('POST', '/api/quote', { items: ['book1:print'] })).json;
    assert.equal(q.total, 650);
    assert.equal(q.needsShipping, true);
    assert.deepEqual(q.bookIds, []);
    q = (await req('POST', '/api/quote', { items: ['book1', 'book2:print', 'bundle-1:print'] })).json;
    assert.deepEqual(q.lines.map((l) => l.key).sort(), ['book1', 'bundle-1:print']); // print bundle covers the print part
    assert.equal(q.total, 450 + 1500);
    assert.deepEqual(q.bookIds, ['book1']);
    q = (await req('POST', '/api/quote', { items: ['bundle-1:print', 'bundle-3:print'] })).json;
    assert.deepEqual(q.printBookIds.length, 7);
    assert.equal(q.total, 3200);
  });

  await t.test('delivery areas come from the saved Bosta list', async () => {
    const cities = (await req('GET', '/api/shipping/cities')).json;
    assert.ok(cities.length >= 20 && cities.some((c) => c.id === cairo.id));
    const zones = (await req('GET', `/api/shipping/cities/${cairo.id}/zones`)).json;
    assert.ok(zones.some((z) => z.id === zone.id && z.districts.length > 1));
    assert.equal((await req('GET', '/api/shipping/cities/nope/zones')).status, 404);
  });

  await t.test('address is required and checked against Bosta areas', async () => {
    assert.match((await buy(['book1:print'])).json.error, /المحافظة/);
    assert.match((await buy(['book1:print'], { ...address, zoneId: 'x' })).json.error, /المنطقة/);
    assert.match((await buy(['book1:print'], { ...address, firstLine: 'abc' })).json.error, /العنوان/);
    const bad = await req('POST', '/api/checkout', { items: ['book1:print'], customer: { ...customer, phone: '0123' }, shipping: address });
    assert.equal(bad.status, 400);
    // PDF-only orders need no address
    assert.equal((await buy(['book1'])).status, 200);
  });

  let order;
  await t.test('after payment a prepaid Bosta shipment is created once', async () => {
    const c = await buy(['book1', 'book2:print'], address);
    assert.equal(c.status, 200, c.text);
    order = link(c);
    await settle();
    assert.equal(created.length, 0); // nothing ships before payment
    await req('POST', '/api/mock/complete', { id: order.id, t: order.tok, result: 'success' });
    await req('POST', '/api/mock/complete', { id: order.id, t: order.tok, result: 'success' });
    await settle();
    assert.equal(created.length, 1);
    const { headers, body, url } = created[0];
    assert.match(url, /\/deliveries\?apiVersion=1$/);
    assert.equal(headers.Authorization, 'bosta_test_key');
    assert.equal(body.type, 10);
    assert.equal(body.cod, 0);
    assert.equal(body.businessReference, order.id);
    assert.equal(body.uniqueBusinessReference, order.id);
    assert.equal(body.dropOffAddress.city, 'Cairo');
    assert.equal(body.dropOffAddress.districtId, address.districtId);
    assert.equal(body.receiver.phone, customer.phone);
    assert.equal(body.specs.packageDetails.itemsCount, 1);
    assert.equal(body.webhookUrl, 'https://shop.example/api/bosta/webhook');
    assert.deepEqual(body.webhookCustomHeaders, { Authorization: 'hook-secret' });

    const o = (await req('GET', `/api/orders/${order.id}?t=${order.tok}`)).json;
    assert.equal(o.shipping.trackingNumber, '70000001');
    assert.match(o.shipping.trackingUrl, /70000001/);
    assert.match(o.shipping.address, /12 شارع التحرير/);
    assert.deepEqual(o.downloads.map((d) => d.bookId), ['book1']); // only the PDF is downloadable
    assert.equal((await req('GET', `/download/${order.id}/book2?t=${order.tok}`)).status, 403);
  });

  await t.test('Bosta status updates: secret checked, state shown to the buyer', async () => {
    const hook = (body, secret = 'hook-secret') => req('POST', '/api/bosta/webhook', body, { Authorization: secret });
    assert.equal((await hook({ trackingNumber: 70000001, state: 41 }, 'wrong')).status, 401);
    assert.equal((await hook({ trackingNumber: 70000001, businessReference: order.id, state: 41, timeStamp: Date.now() })).status, 200);
    let o = (await req('GET', `/api/orders/${order.id}?t=${order.tok}`)).json;
    assert.equal(o.shipping.state, 41);
    assert.match(o.shipping.label, /خرجت للتوصيل/);
    await hook({ trackingNumber: 70000001, state: 45 }); // found by tracking number alone
    o = (await req('GET', `/api/orders/${order.id}?t=${order.tok}`)).json;
    assert.match(o.shipping.label, /تم توصيل/);
    assert.equal(o.shipping.history.length, 3);
    assert.equal((await hook({ trackingNumber: 1, state: 45 })).status, 200); // unknown shipment: acknowledged, ignored
  });

  await t.test('a failed shipment is recorded and can be retried from admin', async () => {
    failNext = true;
    const c = await buy(['book3:print'], address);
    const o = link(c);
    await req('POST', '/api/mock/complete', { id: o.id, t: o.tok, result: 'success' });
    await settle();
    const auth = { Authorization: 'Bearer secret-admin' };
    let row = (await req('GET', '/api/admin/orders', null, auth)).json.find((x) => x.id === o.id);
    assert.equal(row.shipping.status, 'failed');
    assert.match(row.shipping.error, /3001/);
    const r = await req('POST', `/api/admin/orders/${o.id}/ship`, null, auth);
    assert.equal(r.json.shipment.status, 'created');
    row = (await req('GET', '/api/admin/orders', null, auth)).json.find((x) => x.id === o.id);
    assert.ok(row.shipping.trackingNumber);
  });
});
