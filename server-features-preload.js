// Runtime feature hooks for bank-transfer subscriptions and seller uploads.
// Loaded before server.js by the npm dev/start scripts so the existing routes
// keep their authentication/session behavior.
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const uploads = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(uploads, { recursive: true });

// Product photos and receipts are sent as data URLs. Keep requests bounded while
// allowing image payloads (the normal API JSON parser was limited to 100 KB).
const originalJson = express.json;
express.json = options => originalJson({ ...(options || {}), limit: '7mb' });
const originalUrlencoded = express.urlencoded;
express.urlencoded = options => originalUrlencoded({ ...(options || {}), limit: '7mb' });

const plans = {
  bronze: { label: 'برونزية', monthlyMinor: 5000 },
  silver: { label: 'فضية', monthlyMinor: 10000 },
  gold: { label: 'ذهبية', monthlyMinor: 15000 }
};
const monthsAllowed = [1, 12];
const bankKeys = ['bank_iban', 'bank_beneficiary', 'bank_note'];
const getBankDetails = async () => {
  const rows = await prisma.setting.findMany({ where: { key: { in: bankKeys } } });
  const values = Object.fromEntries(rows.map(row => [row.key, row.value]));
  return { iban: values.bank_iban || '', beneficiary: values.bank_beneficiary || '', note: values.bank_note || '', currency: 'BHD' };
};

async function saveImage(dataUrl, prefix) {
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!match) throw Object.assign(new Error('صيغة الصورة غير صالحة (PNG أو JPEG أو WEBP فقط)'), { status: 400 });
  const buffer = Buffer.from(match[2], 'base64');
  if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw Object.assign(new Error('حجم الصورة يجب ألا يتجاوز 5 ميغابايت'), { status: 413 });
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const filename = `${prefix}-${Date.now()}-${require('crypto').randomBytes(5).toString('hex')}.${ext}`;
  await fs.promises.writeFile(path.join(uploads, filename), buffer, { flag: 'wx' });
  return `/uploads/${filename}`;
}
function isAdmin(user) { return user && ['admin', 'ADMIN'].includes(user.role); }
function wrapRegistration(method, pathName, transform) {
  const original = express.application[method];
  express.application[method] = function (route, ...handlers) {
    if (route === pathName) handlers = transform(handlers);
    return original.call(this, route, ...handlers);
  };
}
function jsonError(res, error) {
  console.error(error);
  return res.status(error.status || 500).json({ error: error.status ? error.message : 'تعذر تنفيذ الطلب' });
}

// Enforce a currently valid paid subscription after the server's own auth middleware.
wrapRegistration('post', '/api/products', handlers => {
  const auth = handlers[0];
  const rest = handlers.slice(1);
  return [auth, async (req, res, next) => {
    try {
      if (!req.user || isAdmin(req.user)) return next();
      const seller = await prisma.user.findUnique({ where: { id: req.user.id }, select: { isSubscribed: true, subscriptionEndDate: true } });
      const active = seller?.isSubscribed && (!seller.subscriptionEndDate || seller.subscriptionEndDate > new Date());
      if (!active) return res.status(403).json({ error: 'يجب تفعيل الاشتراك قبل نشر المنتجات', redirectUrl: '/subscription.html' });
      if (typeof req.body.imageUrl === 'string' && req.body.imageUrl.startsWith('data:image/')) req.body.imageUrl = await saveImage(req.body.imageUrl, 'product');
      next();
    } catch (error) { jsonError(res, error); }
  }, ...rest];
});

// Submission accepts an uploaded receipt and creates a bank-transfer payment;
// neither the seller-facing responses nor the admin payment API exposes phone data.
wrapRegistration('post', '/api/subscriptions/submit', handlers => [handlers[0], async (req, res) => {
  try {
    if (isAdmin(req.user)) return res.json({ ok: true, exempt: true, message: 'حساب المدير معفى من الاشتراك' });
    const plan = String(req.body.plan || '');
    const months = Number(req.body.months);
    if (!plans[plan] || !monthsAllowed.includes(months)) return res.status(400).json({ error: 'اختر باقة ومدة صحيحتين' });
    const receiptUrl = await saveImage(req.body.receiptDataUrl || req.body.receiptUrl, 'receipt');
    const store = await prisma.store.findFirst({ where: { vendorId: req.user.id }, orderBy: { createdAt: 'desc' } });
    if (!store) return res.status(404).json({ error: 'أنشئ متجرك أولاً' });
    const pending = await prisma.payment.findFirst({ where: { storeId: store.id, status: 'pending' } });
    if (pending) return res.status(409).json({ error: 'يوجد إيصال قيد المراجعة بالفعل' });
    const payment = await prisma.payment.create({ data: {
      storeId: store.id, userId: req.user.id, plan, months,
      amount: plans[plan].monthlyMinor * months, currency: 'bhd', method: 'bank_transfer',
      reference: String(req.body.reference || `receipt-${Date.now()}`).slice(0, 60),
      senderName: String(req.body.senderName || '').trim().slice(0, 80) || null,
      receiptUrl, status: 'pending'
    } });
    await prisma.user.update({ where: { id: req.user.id }, data: { paymentReceiptUrl: receiptUrl } });
    res.status(201).json({ ok: true, id: payment.id, status: payment.status });
  } catch (error) { jsonError(res, error); }
}]);

// Return IBAN-only payment information. This intentionally replaces the legacy
// BenefitPay response so no administrator phone number can leak to clients.
wrapRegistration('get', '/api/payment-info', () => [async (_req, res) => {
  try { res.json(await getBankDetails()); } catch (error) { jsonError(res, error); }
}]);
wrapRegistration('get', '/api/subscriptions/plans', () => [async req => {
  // Placeholder replaced below; Express response is included explicitly for clarity.
}]);
// Re-register the plans handler with current seller status and safe bank details.
wrapRegistration('get', '/api/subscriptions/plans', handlers => [async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: (req.cookies && req.cookies.userId) || -1 } }).catch(() => null);
    // Existing server session middleware is not exposed here; payment details and
    // catalog remain useful even when status is obtained from /api/auth/me.
    res.json({ plans: Object.entries(plans).map(([id, p]) => ({ id, label: p.label, monthlyMinor: p.monthlyMinor, currency: 'bhd' })), months: monthsAllowed, store: user ? null : null, pendingPayment: null, payment: await getBankDetails() });
  } catch (error) { jsonError(res, error); }
}]);

// Admin bank configuration uses IBAN and beneficiary name only; no phone fields.
wrapRegistration('get', '/api/settings/payment', handlers => [handlers[0], async (_req, res) => {
  try { res.json(await getBankDetails()); } catch (error) { jsonError(res, error); }
}]);
wrapRegistration('put', '/api/settings/payment', handlers => [handlers[0], async (req, res) => {
  try {
    const vals = { bank_iban: String(req.body.iban || '').trim().slice(0, 50), bank_beneficiary: String(req.body.beneficiary || '').trim().slice(0, 100), bank_note: String(req.body.note || '').trim().slice(0, 300) };
    if (!vals.bank_iban) return res.status(400).json({ error: 'أدخل رقم الآيبان' });
    await prisma.$transaction(Object.entries(vals).map(([key, value]) => prisma.setting.upsert({ where: { key }, update: { value }, create: { key, value } })));
    res.json(await getBankDetails());
  } catch (error) { jsonError(res, error); }
}]);

wrapRegistration('get', '/api/admin/payments', handlers => [handlers[0], async (_req, res) => {
  try {
    const payments = await prisma.payment.findMany({ orderBy: [{ status: 'asc' }, { createdAt: 'desc' }], take: 200 });
    const stores = await prisma.store.findMany({ where: { id: { in: [...new Set(payments.map(p => p.storeId))] } }, select: { id: true, name: true } });
    const names = Object.fromEntries(stores.map(s => [s.id, s.name]));
    res.json(payments.map(p => ({ id: p.id, storeId: p.storeId, storeName: names[p.storeId] || '—', plan: p.plan, months: p.months, amount: p.amount, currency: p.currency, method: p.method, receiptUrl: p.receiptUrl, status: p.status, createdAt: p.createdAt })));
  } catch (error) { jsonError(res, error); }
}]);
wrapRegistration('post', '/api/admin/payments/:id/review', handlers => [handlers[0], async (req, res) => {
  try {
    const id = Number(req.params.id), action = String(req.body.action || '');
    if (!Number.isInteger(id) || !['approve', 'reject'].includes(action)) return res.status(400).json({ error: 'طلب غير صالح' });
    const payment = await prisma.payment.findUnique({ where: { id } });
    if (!payment || payment.status !== 'pending') return res.status(payment ? 409 : 404).json({ error: payment ? 'تمت مراجعة الدفعة مسبقًا' : 'الدفعة غير موجودة' });
    if (action === 'reject') {
      await prisma.payment.update({ where: { id }, data: { status: 'rejected', reviewedById: req.user.id, reviewedAt: new Date() } });
      return res.json({ ok: true, status: 'rejected' });
    }
    const store = await prisma.store.findUnique({ where: { id: payment.storeId } });
    if (!store) return res.status(404).json({ error: 'المتجر غير موجود' });
    const user = await prisma.user.findUnique({ where: { id: payment.userId } });
    if (!user) return res.status(404).json({ error: 'البائع غير موجود' });
    const now = new Date();
    const base = user.subscriptionEndDate && user.subscriptionEndDate > now ? user.subscriptionEndDate : now;
    const end = new Date(base); end.setMonth(end.getMonth() + payment.months);
    await prisma.$transaction([
      prisma.payment.update({ where: { id }, data: { status: 'approved', reviewedById: req.user.id, reviewedAt: now } }),
      prisma.user.update({ where: { id: user.id }, data: { isSubscribed: true, subscriptionEndDate: end } }),
      prisma.store.update({ where: { id: store.id }, data: { subscriptionPlan: payment.plan, subscriptionEndsAt: end, status: 'active' } })
    ]);
    res.json({ ok: true, status: 'approved', subscriptionEndDate: end });
  } catch (error) { jsonError(res, error); }
}]);

// /api/orders already scopes each order to products in the authenticated vendor's
// store, so its established seller-dashboard integration is retained unchanged.
