'use strict';

// Subscription feature routes are registered by server.js. Load this before the
// compatibility preload so these handlers remain authoritative in production.
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const uploadDir = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });

const defaults = { bronze: 5000, silver: 10000, gold: 25000 };
const planMonths = { bronze: 3, silver: 6, gold: 12 };
const planLabels = { bronze: '3 أشهر', silver: '6 أشهر', gold: 'سنة كاملة' };
const priceKey = id => `subscription_price_${planMonths[id]}`;
const setting = async key => (await prisma.setting.findUnique({ where: { key } }))?.value || '';
const saveSettings = async values => prisma.$transaction(Object.entries(values).map(([key, value]) =>
  prisma.setting.upsert({ where: { key }, update: { value: String(value) }, create: { key, value: String(value) } })
));

function imageDataUrl(dataUrl) {
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!match) throw Object.assign(new Error('ارفع صورة إيصال بصيغة PNG أو JPEG أو WEBP'), { status: 400 });
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) throw Object.assign(new Error('يجب ألا يتجاوز حجم الإيصال 5 ميغابايت'), { status: 413 });
  return { bytes, ext: match[1] === 'jpeg' ? 'jpg' : match[1] };
}

async function getConfig() {
  const entries = await Promise.all(Object.keys(defaults).map(async id => [id, Number(await setting(priceKey(id))) || defaults[id]]));
  return { iban: await setting('bank_iban'), beneficiary: await setting('bank_beneficiary'), note: await setting('bank_note'), prices: Object.fromEntries(entries) };
}

async function notifyAdmin(payment, store, vendor) {
  try {
    const nodemailer = require('nodemailer');
    const admin = process.env.ADMIN_EMAIL || (await prisma.user.findFirst({ where: { role: 'admin' }, select: { email: true } }))?.email;
    if (!admin || !process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
      console.warn('Subscription notification skipped: configure ADMIN_EMAIL and SMTP_HOST/SMTP_USER/SMTP_PASS.');
      return;
    }
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: String(process.env.SMTP_SECURE || '').toLowerCase() === 'true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
    await transporter.sendMail({
      from: process.env.MAIL_FROM || process.env.SMTP_USER,
      to: admin,
      subject: `إيصال اشتراك جديد - ${store.name}`,
      text: `رفع البائع ${vendor.name} (${vendor.email}) إيصال اشتراك جديد.\nالمتجر: ${store.name}\nالباقة: ${planLabels[payment.plan]}\nالمبلغ: ${(payment.amount / 1000).toFixed(3)} BHD\nالمرجع: ${payment.reference}\nراجع لوحة المدير: ${process.env.APP_URL || ''}/subscription-admin.html`,
      html: `<p>رفع البائع <b>${escapeHtml(vendor.name)}</b> إيصال اشتراك جديد.</p><p>المتجر: ${escapeHtml(store.name)}<br>الباقة: ${planLabels[payment.plan]}<br>المبلغ: ${(payment.amount / 1000).toFixed(3)} BHD<br>المرجع: ${escapeHtml(payment.reference)}</p><p><a href="${escapeHtml(process.env.APP_URL || '')}/subscription-admin.html">فتح لوحة مراجعة الاشتراكات</a></p>`
    });
  } catch (error) {
    // Mail outages must not discard the seller's saved payment receipt.
    console.error('Subscription notification email failed:', error.message);
  }
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
function wrap(method, route, transform) {
  const original = express.application[method];
  express.application[method] = function (registeredRoute, ...handlers) {
    if (registeredRoute === route) handlers = transform(handlers);
    return original.call(this, registeredRoute, ...handlers);
  };
}

wrap('get', '/api/payment-info', () => [async (_req, res) => {
  try { const config = await getConfig(); res.json({ iban: config.iban, beneficiary: config.beneficiary, note: config.note, currency: 'BHD' }); }
  catch (error) { console.error(error); res.status(500).json({ error: 'تعذر تحميل بيانات الدفع' }); }
}]);

wrap('get', '/api/subscriptions/plans', () => [async (req, res) => {
  try {
    const config = await getConfig();
    const plans = Object.entries(defaults).map(([id]) => ({ id, label: planLabels[id], months: planMonths[id], amountMinor: config.prices[id], monthlyMinor: config.prices[id], currency: 'bhd' }));
    let pendingPayment = null;
    if (req.user) {
      const store = await prisma.store.findFirst({ where: { vendorId: req.user.id }, orderBy: { createdAt: 'desc' } });
      if (store) pendingPayment = await prisma.payment.findFirst({ where: { storeId: store.id, status: 'pending' }, orderBy: { createdAt: 'desc' }, select: { id: true, plan: true, months: true, amount: true, reference: true, createdAt: true } });
    }
    res.json({ plans, months: [3, 6, 12], pendingPayment, payment: { iban: config.iban, beneficiary: config.beneficiary, note: config.note } });
  } catch (error) { console.error(error); res.status(500).json({ error: 'تعذر تحميل الباقات' }); }
}]);

wrap('post', '/api/subscriptions/submit', handlers => {
  const auth = handlers[0];
  return [auth, async (req, res) => {
    let receiptPath;
    try {
      if (req.user.role === 'admin' || req.user.role === 'ADMIN') return res.json({ ok: true, exempt: true });
      const plan = String(req.body.plan || '');
      const months = Number(req.body.months);
      const reference = String(req.body.reference || '').trim().slice(0, 60);
      if (!planMonths[plan] || planMonths[plan] !== months) return res.status(400).json({ error: 'اختر باقة صحيحة' });
      if (reference.length < 3) return res.status(400).json({ error: 'أدخل رقم مرجع صحيحاً (3 خانات على الأقل)' });
      const image = imageDataUrl(req.body.receiptDataUrl || req.body.receiptUrl);
      const store = await prisma.store.findFirst({ where: { vendorId: req.user.id }, orderBy: { createdAt: 'desc' } });
      if (!store) return res.status(404).json({ error: 'أنشئ متجرك أولاً' });
      if (await prisma.payment.findFirst({ where: { storeId: store.id, status: 'pending' } })) return res.status(409).json({ error: 'يوجد إيصال قيد المراجعة بالفعل' });
      const config = await getConfig();
      const filename = `subscription-receipt-${Date.now()}-${crypto.randomBytes(5).toString('hex')}.${image.ext}`;
      receiptPath = path.join(uploadDir, filename);
      await fs.promises.writeFile(receiptPath, image.bytes, { flag: 'wx' });
      const payment = await prisma.payment.create({ data: {
        storeId: store.id, userId: req.user.id, plan, months,
        amount: config.prices[plan], currency: 'bhd', method: 'bank_transfer', reference,
        receiptUrl: `/uploads/${filename}`, status: 'pending'
      } });
      await notifyAdmin(payment, store, req.user);
      res.status(201).json({ ok: true, id: payment.id, status: payment.status });
    } catch (error) {
      if (receiptPath) await fs.promises.unlink(receiptPath).catch(() => {});
      console.error('Subscription receipt submission error:', error);
      res.status(error.status || 500).json({ error: error.status ? error.message : 'تعذر إرسال طلب الاشتراك' });
    }
  }];
});

wrap('get', '/api/settings/payment', handlers => [handlers[0], async (_req, res) => {
  try { res.json(await getConfig()); } catch (error) { console.error(error); res.status(500).json({ error: 'تعذر تحميل الإعدادات' }); }
}]);
wrap('put', '/api/settings/payment', handlers => [handlers[0], async (req, res) => {
  try {
    const iban = String(req.body.iban || '').trim().replace(/\s+/g, '').slice(0, 50);
    if (iban && !/^[A-Za-z0-9]{12,34}$/.test(iban)) return res.status(400).json({ error: 'رقم الآيبان غير صالح' });
    const values = { bank_iban: iban, bank_beneficiary: String(req.body.beneficiary || '').trim().slice(0, 100), bank_note: String(req.body.note || '').trim().slice(0, 300) };
    for (const id of Object.keys(defaults)) {
      const amount = Number(req.body.prices?.[id]);
      if (!Number.isInteger(amount) || amount < 1 || amount > 100000000) return res.status(400).json({ error: 'أدخل أسعاراً صحيحة بالدينار البحريني' });
      values[priceKey(id)] = amount;
    }
    await saveSettings(values);
    res.json(await getConfig());
  } catch (error) { console.error(error); res.status(500).json({ error: 'تعذر حفظ إعدادات الدفع والاشتراكات' }); }
}]);

wrap('get', '/api/admin/payments', handlers => [handlers[0], async (_req, res) => {
  try {
    const payments = await prisma.payment.findMany({ orderBy: [{ status: 'asc' }, { createdAt: 'desc' }], take: 200 });
    const storeIds = [...new Set(payments.map(p => p.storeId))];
    const stores = await prisma.store.findMany({ where: { id: { in: storeIds } }, select: { id: true, name: true } });
    const names = Object.fromEntries(stores.map(s => [s.id, s.name]));
    res.json(payments.map(p => ({ id: p.id, storeId: p.storeId, storeName: names[p.storeId] || '—', plan: p.plan, months: p.months, amount: p.amount, currency: p.currency, method: p.method, reference: p.reference, receiptUrl: p.receiptUrl, status: p.status, createdAt: p.createdAt })));
  } catch (error) { console.error(error); res.status(500).json({ error: 'تعذر تحميل المدفوعات' }); }
}]);
