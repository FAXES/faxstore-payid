/**
 * PayID for FaxStore - by Weblutions
 *
 * Customers pay from their banking app to the store's PayID with a reference, then staff mark the order paid at
 * /staff/payid once the money arrives. PayID only works between Australian bank accounts, so it's offered when the
 * store charges in AUD. Settings are in apps/configs/payid.json.
 */
const crypto = require('crypto');
const { log } = require('../src/utils/log');

const VERSION = '1.0.0';
const APP_ID = 'payid';
const DEFAULTS = {
    payId: '',
    accountName: '',
    label: 'Pay with PayID',
    instructions: 'Open your banking app and pay the PayID below. Put the reference in the description so we can match your payment. Your order is ready as soon as it arrives.',
    hours: 72
};
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

module.exports = async function(app, connection, bot, faxstore) {
    if(!faxstore.payments?.register) return log(`@BOLD@RED[PAYID]: @RESETPayID needs FaxStore 3.4.0 or newer. Update FaxStore to use it.`);
    const {getUserInfo, hasPermission, createAuditLog, config} = faxstore.core;
    const db = (sql, params = []) => connection.promise().query(sql, params).then(r => r[0]);
    const site = async () => (await db('SELECT * FROM sitesettings WHERE id = 1'))[0] || {};
    const domain = String(config.siteInformation.domain || '').replace(/\/+$/, '');
    const money = c => `${Number(c.total).toFixed(2)} ${c.currency}`;
    const cfg = faxstore.apps.config(APP_ID, DEFAULTS);

    faxstore.payments.register(APP_ID, {
        name: 'PayID', label: cfg.get().label, icon: 'fa-solid fa-building-columns', expires: cfg.get().hours,
        enabled: () => !!(cfg.get().payId && cfg.get().accountName) && String(config.payments.currency).toUpperCase() === 'AUD',
        create: checkout => ({url: `${domain}/payid/pay/${checkout.id}`, reference: Array.from(crypto.randomBytes(8), b => CHARS[b % 32]).join('')}),
        // Customers come back here once they've sent the money. Staff are told the first time.
        async verify(checkout) {
            const [row] = checkout.sentAt ? [] : await db('SELECT payload FROM checkout_sessions WHERE id = ? AND status IS NULL', [checkout.id]);
            if(row) {
                await db('UPDATE checkout_sessions SET payload = ? WHERE id = ? AND status IS NULL', [JSON.stringify({...JSON.parse(row.payload), sentAt: Date.now()}), checkout.id]);
                createAuditLog(checkout.userId, 'PayID Payment Sent', `says they've sent ${money(checkout)} by PayID with the reference ${checkout.reference}. [Check it](${domain}/staff/payid).`);
            }
            return {status: 'pending', message: "Thanks! We'll confirm your PayID payment as soon as it arrives."};
        }
    });

    async function staff(req, res, permission) {
        if(!req.isAuthenticated()) return void res.redirect('/login');
        const user = await getUserInfo(req, res);
        if(hasPermission(user, permission)) return user;
        res.render('utils/403', {userInfo: user, siteInfo: await site()});
    }

    app.get('/payid/pay/:id', async (req, res) => {
        if(!req.isAuthenticated()) return res.redirect(`/login?redirect=${encodeURIComponent(req.originalUrl)}`);
        const checkout = await faxstore.payments.find(String(req.params.id));
        if(checkout?.gateway !== APP_ID || checkout.userId !== String(req.user.id)) return res.redirect('/cart');
        if(checkout.status === 'complete') return res.redirect(`/user/${req.user.id}`);
        res.render('apps/payid-pay', {userInfo: await getUserInfo(req, res), siteInfo: await site(), checkout, payid: cfg.get()});
    });

    app.get('/staff/payid', async (req, res) => {
        const user = await staff(req, res, 'MANAGE_STORE');
        if(!user) return;
        const rows = await db('SELECT CAST(id AS CHAR) AS id, sessionId, userId, createdAt, payload FROM checkout_sessions WHERE status IS NULL AND sessionId IS NOT NULL');
        const pending = rows.map(r => ({...JSON.parse(r.payload || '{}'), id: r.id, reference: r.sessionId, userId: String(r.userId), createdAt: Number(r.createdAt)}))
            .filter(c => c.gateway === APP_ID)
            .sort((a, b) => !!b.sentAt - !!a.sentAt || b.createdAt - a.createdAt);
        const ids = [...new Set(pending.map(p => p.userId))];
        const people = ids.length ? await db(`SELECT userId, userImage FROM users WHERE userId IN (${ids.map(() => '?').join(', ')})`, ids) : [];
        pending.forEach(p => p.avatar = people.find(u => String(u.userId) === p.userId)?.userImage || null);
        const [month] = await db('SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS total FROM payments WHERE method = ? AND createdAt >= ?', ['via PayID', String(Date.now() - 30 * 86400000)]);
        const isOwner = hasPermission(user, 'OWNER');
        res.render('apps/payid-staff', {user, settings: await site(), payid: {config: cfg.get(), pending, month, isOwner, tab: isOwner && req.query.tab === 'settings' ? 'settings' : 'payments', aud: String(config.payments.currency).toUpperCase() === 'AUD'}});
    });

    app.post('/backend/payid/settings', async (req, res) => {
        if(!await staff(req, res, 'OWNER')) return;
        const b = req.body || {}, text = (v, max) => String(v ?? '').trim().slice(0, max);
        cfg.update({payId: text(b.payId, 100), accountName: text(b.accountName, 140), label: text(b.label, 60) || DEFAULTS.label, instructions: text(b.instructions, 1000), hours: Math.min(Math.max(parseInt(b.hours, 10) || DEFAULTS.hours, 1), 720)});
        Object.assign(faxstore.payments.get(APP_ID), {label: cfg.get().label, expires: cfg.get().hours});
        createAuditLog(req.user.id, 'PayID Settings', 'updated the PayID settings.');
        res.redirect(`/staff/payid?tab=settings&n=${encodeURIComponent('PayID settings saved.')}`);
    });

    app.post('/backend/payid/:id/:action', async (req, res) => {
        if(!await staff(req, res, 'MANAGE_STORE')) return;
        const back = (msg, color = 'green') => res.redirect(`/staff/payid?n=${encodeURIComponent(msg)}&nc=${color}`);
        const checkout = await faxstore.payments.find(String(req.params.id));
        if(checkout?.gateway !== APP_ID || checkout.status === 'complete') return back('That payment has already been handled or has expired.', 'red');
        const who = `${checkout.reference} (${money(checkout)}) from ${checkout.user?.username || checkout.userId}`;
        if(req.params.action === 'paid') {
            if(!await faxstore.payments.complete(checkout.id, {id: checkout.reference, email: checkout.user?.email || null})) return back('That payment has already been handled.', 'red');
            createAuditLog(req.user.id, 'PayID Payment Received', `marked the PayID payment ${who} as received.`);
            return back(`Payment ${checkout.reference} marked as received. The customer has their order.`);
        }
        if(req.params.action !== 'cancel') return back('Unknown action.', 'red');
        await db('DELETE FROM checkout_sessions WHERE id = ? AND status IS NULL', [checkout.id]);
        createAuditLog(req.user.id, 'PayID Payment Cancelled', `cancelled the PayID payment ${who}.`);
        back(`Payment ${checkout.reference} cancelled.`);
    });

    faxstore.apps.register({
        id: APP_ID, name: 'PayID', version: VERSION, author: 'Weblutions', icon: 'building-columns', url: 'https://docs.weblutions.com',
        description: 'Take PayID payments from Australian customers and mark them paid when the money arrives.',
        staffPage: {name: 'PayID', link: '/staff/payid', icon: 'building-columns', id: APP_ID}
    }, __filename);
};
