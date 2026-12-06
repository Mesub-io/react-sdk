/**
 * The playground's merchant server on FakeMesub: no backend, no wallet, no
 * key. Mesub is the fake of `@mesub/node/testing`, seeded with a plan, a
 * subscription and two offers, so every screen of the widget can be clicked
 * through. A checkout link opens a stand-in payment page here, whose Pay
 * marks the purchase paid as Mesub's checkout would.
 *
 * The routes under /api/mesub/offers and /api/mesub/purchases stand in for
 * the ones @mesub/node will mount (Mesub-io/node-sdk#198).
 *
 *   pnpm playground:fake
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sdk = resolve(
    process.env.MESUB_NODE_SDK ?? fileURLToPath(new URL('../../node-sdk', import.meta.url)),
);
if (!existsSync(`${sdk}/dist/testing.js`)) {
    console.error(`No build of @mesub/node with FakeMesub at ${sdk}: pnpm build there.`);
    process.exit(1);
}

const express = createRequire(`${sdk}/package.json`)('express');
const { FakeMesub } = await import(pathToFileURL(`${sdk}/dist/testing.js`).href);
const { mesubRoutes } = await import(pathToFileURL(`${sdk}/dist/express.js`).href);

const page = process.env.PLAYGROUND_PAGE ?? 'http://localhost:5173';
const port = Number(process.env.PLAYGROUND_SERVER_PORT ?? 5174);
const WALLET = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const PROJECT = 'Northwind';

const fake = new FakeMesub({
    plans: [
        { slug: 'pro', name: 'Pro', amount: '9990000', amount_display: '9.99', period_hours: 720 },
    ],
    checkoutUrl: (purchase) => `${page}/api/fake/pay/${purchase.id}`,
});
const mesub = fake.client();

// What the merchant sells: a plan, and the same access sold once two ways.
const lifetime = fake.addOffer({
    name: 'Pro for life',
    description: 'Every Pro feature, paid once.',
    access: 'pro',
    amount: '199000000',
    access_kind: 'lifetime',
});
const pass = fake.addOffer({
    name: 'Pro, 30 days',
    access: 'pro',
    amount: '25000000',
    access_kind: 'pass',
    access_days: 30,
});
fake.addSubscription({ wallet: WALLET, plan: 'pro', external_id: 'customer-1', status: 'active' });
// One pass bought earlier, so the list is not empty.
const earlier = await mesub.offers.checkout(pass.id, { external_id: 'customer-1' });
fake.pay(earlier.purchase.id, { paid_at: new Date(Date.now() - 12 * 86_400_000).toISOString() });

const COOKIE = 'playground-user';
function userOf(req) {
    const cookie = (req.headers.cookie ?? '')
        .split('; ')
        .find((each) => each.startsWith(`${COOKIE}=`));
    if (!cookie) return null;
    try {
        const { id, email } = JSON.parse(decodeURIComponent(cookie.slice(COOKIE.length + 1)));
        return typeof id === 'string' && id !== '' ? { id, email: email || null } : null;
    } catch {
        return null;
    }
}

const display = (amount, decimals) => {
    const text = (Number(amount) / 10 ** decimals).toFixed(decimals).replace(/\.?0+$/, '');
    return text === '' ? '0' : text;
};

function shownOffer(offer) {
    return {
        id: offer.id,
        name: offer.name,
        description: offer.description,
        project_name: PROJECT,
        logo_url: null,
        amount: offer.amount,
        amount_display: display(offer.amount, offer.decimals),
        decimals: offer.decimals,
        symbol: offer.token,
        token: null,
        amount_usd: offer.amount_usd,
        access_kind: offer.access_kind,
        access_days: offer.access_days,
        available: offer.status === 'active',
    };
}

const app = express();

app.get('/api/me', (req, res) => res.json({ user: userOf(req) }));
app.post('/api/login', express.json(), (req, res) => {
    const id = String(req.body?.id ?? '').trim();
    const email = String(req.body?.email ?? '').trim();
    if (!id) return res.status(400).json({ error: 'An id is needed.' });
    const value = encodeURIComponent(JSON.stringify({ id, email }));
    res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax`);
    res.json({ user: { id, email: email || null } });
});
app.post('/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    res.json({ user: null });
});

// The merchant's own listing: which offers the page shows a button for.
app.get('/api/offers', (req, res) => res.json({ offers: [lifetime.id, pass.id], fake: true }));

// Stand-ins for the routes @mesub/node will mount (node-sdk#198).
app.get('/api/mesub/offers/:id', async (req, res) => {
    try {
        res.json(shownOffer(await mesub.offers.retrieve(req.params.id)));
    } catch {
        res.status(404).json({ error: { code: 'offer_not_found', message: 'No such offer.' } });
    }
});
app.post('/api/mesub/offers/:id/checkout', async (req, res) => {
    const user = userOf(req);
    if (!user)
        return res
            .status(401)
            .json({ error: { code: 'unauthenticated', message: 'Sign in first.' } });
    try {
        const { url } = await mesub.offers.checkout(req.params.id, {
            external_id: user.id,
            ...(user.email && { email: user.email }),
            success_url: `${page}/?bought=${encodeURIComponent(req.params.id)}`,
            cancel_url: `${page}/`,
        });
        res.status(201).json({ url });
    } catch (error) {
        res.status(error.status ?? 500).json({
            error: { code: error.apiCode ?? 'unexpected', message: error.message },
        });
    }
});
app.get('/api/mesub/purchases', async (req, res) => {
    const user = userOf(req);
    if (!user)
        return res
            .status(401)
            .json({ error: { code: 'unauthenticated', message: 'Sign in first.' } });
    const offers = new Map((await mesub.offers.list()).offers.map((offer) => [offer.id, offer]));
    const purchases = fake.purchases
        .filter((each) => each.status === 'paid' && each.external_id === user.id)
        .sort((a, b) => Date.parse(b.paid_at) - Date.parse(a.paid_at))
        .map((each) => ({
            id: each.id,
            offer: { id: each.offer_id, name: offers.get(each.offer_id)?.name ?? 'Offer' },
            project_name: PROJECT,
            logo_url: null,
            amount: each.amount,
            amount_display: display(each.amount, each.decimals),
            decimals: each.decimals,
            symbol: offers.get(each.offer_id)?.token ?? null,
            access_kind: each.access_kind,
            access_until: each.access_until,
            paid_at: each.paid_at,
            tx_id: each.tx_id,
        }));
    res.json({ purchases, has_more: false });
});

app.use(
    '/api/mesub',
    mesubRoutes({
        client: mesub,
        customer: (req) => {
            const user = userOf(req);
            return user ? { external_id: user.id } : null;
        },
        email: (req) => userOf(req)?.email,
    }),
);

// A stand-in for Mesub's checkout page: Pay marks the purchase paid, as the chain would.
app.get('/api/fake/pay/:id', (req, res) => {
    const purchase = fake.purchases.find((each) => each.id === req.params.id);
    if (!purchase) return res.status(404).send('No such purchase.');
    res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Fake checkout</title>
<style>body{font:16px system-ui;max-width:420px;margin:80px auto;padding:0 20px}button{font:inherit;padding:10px 16px;border-radius:10px;border:1px solid #ccc;cursor:pointer}.pay{background:#121318;color:#fff;border-color:#121318}</style>
<h1>Fake checkout</h1><p>This stands in for Mesub's checkout page. Paying here marks the purchase paid at once, as if the transaction had landed.</p>
<p><code>${purchase.id}</code>: ${display(purchase.amount, purchase.decimals)}, ${purchase.access_kind}</p>
<form method="post" action="/api/fake/pay/${purchase.id}"><button class="pay">Pay</button> <a href="${page}/">Back without paying</a></form>`);
});
app.post('/api/fake/pay/:id', (req, res) => {
    try {
        fake.pay(req.params.id);
    } catch (error) {
        return res.status(409).send(error.message);
    }
    const purchase = fake.purchases.find((each) => each.id === req.params.id);
    res.redirect(303, `${page}/?bought=${encodeURIComponent(purchase.offer_id)}`);
});

app.use((error, req, res, _next) => {
    res.status(500).json({ error: { code: error.code ?? 'unexpected', message: error.message } });
});

app.listen(port, () => {
    console.log(
        `Fake merchant server on http://localhost:${port}, Mesub faked. Sign in as customer-1.`,
    );
});
