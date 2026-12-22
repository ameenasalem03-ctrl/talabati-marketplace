// تحميل أسرار التكامل التي تحقنها v0 (.env.development.local) ثم الإعداد المحلي (.env).
// في الإنتاج/النشر تُحقن المتغيرات مباشرة في البيئة فيتجاهل dotenv الملفات المفقودة.
require('dotenv').config({ path: '.env.development.local' });
require('dotenv').config();
const express = require('express');
const { PrismaClient } = require('@prisma/client');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

// مجلد رفع صور QR الخاصة ببنفت (يُخدم عبر express.static من public)
const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const prisma = new PrismaClient();
const app = express();
const PORT = process.env.PORT || 3000;
const isProd = process.env.NODE_ENV === 'production';
const sessions = new Map();

// حدود طول المدخلات لمنع تخزين ضخم أو هجمات إغراق
const LIMITS = { name: 100, email: 150, text: 2000, phone: 30 };

// كتالوج باقات الاشتراك — مصدر الحقيقة للأسعار خادميًا (لا يُقبل أي سعر من العميل).
// الأسعار بالفلس (1000 فلس = 1 دينار بحريني). التحصيل يدوي عبر بنفت (BenefitPay).
const SUB_CURRENCY = 'bhd';
const SUB_PLANS = {
    bronze: { label: 'برونزية', monthlyMinor: 5000 },  // 5 د.ب / شهر
    silver: { label: 'فضية', monthlyMinor: 10000 },    // 10 د.ب / شهر
    gold: { label: 'ذهبية', monthlyMinor: 15000 }      // 15 د.ب / شهر
};
const SUB_MONTHS = [1, 12];

// مفاتيح إعدادات بنفت الخاصة بالمنصّة (يضبطها المدير من لوحة الإدارة)
const PAY_KEYS = ['benefitpay_number', 'benefitpay_name', 'benefitpay_qr', 'benefitpay_note'];
async function getPaymentSettings() {
    const rows = await prisma.setting.findMany({ where: { key: { in: PAY_KEYS } } });
    const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
    return {
        number: map.benefitpay_number || '',
        name: map.benefitpay_name || '',
        qr: map.benefitpay_qr || '',
        note: map.benefitpay_note || ''
    };
}

function cookie(name, value, maxAge) {
    // Secure يُضاف في الإنتاج فقط لأن معاينة التطوير على http
    return `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${isProd ? '; Secure' : ''}`;
}

function visitorKey(req, res) {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.visitor_id) return cookies.visitor_id;
    const key = crypto.randomBytes(16).toString('hex');
    // كوكي تتبّع الزائر غير حسّاس لذا بدون HttpOnly، لكن مع Secure في الإنتاج
    res.setHeader('Set-Cookie', `visitor_id=${key}; SameSite=Lax; Path=/; Max-Age=31536000${isProd ? '; Secure' : ''}`);
    return key;
}

function parseCookies(header = '') {
    return Object.fromEntries(header.split(';').filter(Boolean).map(part => {
        const index = part.indexOf('=');
        return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
    }));
}

function hashPassword(password) {
    return new Promise((resolve, reject) => {
        const salt = crypto.randomBytes(16).toString('hex');
        crypto.scrypt(password, salt, 64, (error, derivedKey) => {
            if (error) reject(error);
            else resolve(`${salt}:${derivedKey.toString('hex')}`);
        });
    });
}

function verifyPassword(password, storedHash) {
    return new Promise((resolve, reject) => {
        const [salt, key] = storedHash.split(':');
        crypto.scrypt(password, salt, 64, (error, derivedKey) => {
            if (error) reject(error);
            else resolve(crypto.timingSafeEqual(Buffer.from(key, 'hex'), derivedKey));
        });
    });
}

async function currentUser(req) {
    const sessionId = parseCookies(req.headers.cookie).session;
    const userId = sessionId && sessions.get(sessionId);
    return userId ? prisma.user.findUnique({ where: { id: userId } }) : null;
}

function requireAuth(roles = []) {
    return async (req, res, next) => {
        try {
            req.user = await currentUser(req);
            if (!req.user || (roles.length && !roles.includes(req.user.role))) {
                return res.status(401).json({ error: 'يجب تسجيل الدخول بالحساب المناسب أولاً' });
            }
            next();
        } catch (error) {
            console.error(error);
            res.status(500).json({ error: 'تعذر التحقق من الجلسة' });
        }
    };
}

// محدِّد معدّل بسيط في الذاكرة لحماية مسارات الدخول/التسجيل من التخمين
const rateBuckets = new Map();
function rateLimit({ windowMs, max }) {
    return (req, res, next) => {
        const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
        const key = `${ip}:${req.path}`;
        const now = Date.now();
        let bucket = rateBuckets.get(key);
        if (!bucket || now > bucket.reset) {
            bucket = { count: 0, reset: now + windowMs };
            rateBuckets.set(key, bucket);
        }
        bucket.count++;
        if (bucket.count > max) {
            return res.status(429).json({ error: 'عدد المحاولات كبير، يرجى المحاولة بعد قليل' });
        }
        next();
    };
}
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20 });

// رؤوس أمان أساسية (دفاع بالعمق)
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));
app.use(async (req, res, next) => {
    if (req.method === 'GET' && (req.path === '/' || /\.html$/.test(req.path))) {
        try {
            await prisma.visitorEvent.create({ data: { visitorKey: visitorKey(req, res), path: req.path } });
        } catch (error) {
            console.error('Visitor tracking error:', error.message);
        }
    }
    next();
});
// مهم: نخدم مجلد public فقط بدل جذر المشروع، حتى لا نكشف .env و server.js و dev.db و schema.prisma
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/auth/register', authLimiter, async (req, res) => {
    try {
        const { role = 'buyer' } = req.body;
        const name = String(req.body.name || '').trim();
        const normalizedEmail = String(req.body.email || '').trim().toLowerCase();
        const password = String(req.body.password || '');
        if (!name || name.length > LIMITS.name || normalizedEmail.length > LIMITS.email ||
            !normalizedEmail || password.length < 8 || password.length > 200 || !['buyer', 'vendor'].includes(role)) {
            return res.status(400).json({ error: 'أدخل الاسم والبريد وكلمة مرور من 8 أحرف على الأقل' });
        }

        let extraData = {};
        if (role === 'vendor') {
            const vendorCount = await prisma.user.count({ where: { role: 'vendor' } });
            if (vendorCount >= 10) {
                return res.status(403).json({
                    error: 'عذراً، اكتملت المقاعد العشرة المجانية لعرض الإطلاق! لفتح متجرك وتفعيل الاشتراك الشهري، يرجى التواصل مع إدارة المتجر الذكي.'
                });
            }
            const threeMonthsLater = new Date();
            threeMonthsLater.setMonth(threeMonthsLater.getMonth() + 3);
            extraData = {
                subscriptionStatus: 'active',
                subscriptionEnd: threeMonthsLater
            };
        }

        const passwordHash = await hashPassword(password);
        const user = await prisma.user.create({
            data: { name, email: normalizedEmail, passwordHash, role, ...extraData }
        });
        res.status(201).json({ id: user.id, name: user.name, email: user.email, role: user.role });
    } catch (error) {
        if (error.code === 'P2002') return res.status(409).json({ error: 'هذا البريد مستخدم مسبقًا' });
        console.error(error);
        res.status(500).json({ error: 'تعذر إنشاء الحساب' });
    }
});

});

app.post('/api/auth/login', authLimiter, async (req, res) => {
    try {
        const email = String(req.body.email || '').trim().toLowerCase();
        const user = await prisma.user.findUnique({ where: { email } });
        if (!user?.passwordHash || !(await verifyPassword(String(req.body.password || ''), user.passwordHash))) {
            return res.status(401).json({ error: 'البريد أو كلمة المرور غير صحيحة' });
        }
        const sessionId = crypto.randomBytes(32).toString('hex');
        sessions.set(sessionId, user.id);
        res.setHeader('Set-Cookie', cookie('session', sessionId, 86400));
        res.json({ id: user.id, name: user.name, email: user.email, role: user.role });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تسجيل الدخول' });
    }
});

app.post('/api/auth/logout', (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.session) sessions.delete(cookies.session);
    res.setHeader('Set-Cookie', cookie('session', '', 0));
    res.json({ ok: true });
});

app.get('/api/auth/me', async (req, res) => {
    const user = await currentUser(req);
    res.json(user ? { id: user.id, name: user.name, email: user.email, role: user.role, vendorEnabled: user.vendorEnabled } : null);
});

// إصلاح: كان يعدّل المدير نفسه دائمًا. الآن يفعّل وضع البائع لمستخدم مستهدف (userId)،
// ويعود إلى المدير نفسه فقط إذا لم يُمرَّر معرّف، حفاظًا على التوافق.
app.post('/api/auth/enable-vendor', requireAuth(['admin']), async (req, res) => {
    try {
        const targetId = req.body.userId !== undefined ? Number(req.body.userId) : req.user.id;
        if (!Number.isInteger(targetId)) return res.status(400).json({ error: 'معرّف المستخدم غير صحيح' });
        const target = await prisma.user.findUnique({ where: { id: targetId } });
        if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });
        const user = await prisma.user.update({ where: { id: targetId }, data: { vendorEnabled: true } });
        res.json({ id: user.id, role: user.role, vendorEnabled: user.vendorEnabled });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تفعيل وضع البائع' });
    }
});

app.get('/api/products', async (req, res) => {
    try {
        const user = await currentUser(req);
        const isMine = req.query.mine === 'true';
        const requestedStoreId = req.query.storeId === undefined ? null : Number(req.query.storeId);
        if (requestedStoreId !== null && (!Number.isInteger(requestedStoreId) || requestedStoreId < 1)) {
            return res.status(400).json({ error: 'معرّف المتجر غير صحيح' });
        }
        let where = { store: { status: 'active' } };
        if (isMine) {
            where = { store: { vendorId: user?.id || 0 } };
        } else if (user?.role === 'admin' && req.query.all === 'true') {
            where = {};
        }
        if (requestedStoreId !== null) {
            where = isMine
                ? { store: { id: requestedStoreId, vendorId: user?.id || 0 } }
                : { store: { id: requestedStoreId, status: 'active' } };
        }
        const products = await prisma.product.findMany({
            where,
            include: {
                store: {
                    select: {
                        id: true,
                        name: true,
                        description: true,
                        logoUrl: true,
                        welcomeText: true,
                        themeColor: true,
                        accentColor: true,
                        layoutOrder: true,
                        vendor: {
                            select: { contactPhone: true }
                        }
                    }
                }
            }
        });
        res.json(products);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'حدث خطأ أثناء جلب المنتجات' });
    }
});

app.post('/api/orders', requireAuth(['buyer', 'vendor', 'admin']), async (req, res) => {
    try {
        const { items } = req.body;
        if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
            return res.status(400).json({ error: 'بيانات الطلب غير مكتملة' });
        }

        // بيانات التوصيل والدفع: الدفع عند الاستلام (cod) أو تحويل بنفت (benefitpay) الذي يراجعه المدير
        const paymentMethod = req.body.paymentMethod === 'benefitpay' ? 'benefitpay' : 'cod';
        const paymentReference = String(req.body.paymentReference || '').trim();
        if (paymentMethod === 'benefitpay' && (paymentReference.length < 3 || paymentReference.length > 60)) {
            return res.status(400).json({ error: 'أدخل رقم مرجع تحويل بنفت (بين 3 و60 خانة)' });
        }
        const customerName = String(req.body.customerName || '').trim();
        const customerPhone = String(req.body.customerPhone || '').trim();
        const deliveryAddress = String(req.body.deliveryAddress || '').trim();
        if (!customerName || customerName.length > LIMITS.name) {
            return res.status(400).json({ error: 'أدخل اسم المستلِم' });
        }
        if (!/^[0-9+\-\s]{6,20}$/.test(customerPhone)) {
            return res.status(400).json({ error: 'أدخل رقم هاتف صحيح للتواصل' });
        }
        if (!deliveryAddress || deliveryAddress.length > LIMITS.text) {
            return res.status(400).json({ error: 'أدخل عنوان التوصيل' });
        }

        const quantities = new Map();
        for (const item of items) {
            const productId = Number(item.productId);
            const quantity = Number(item.quantity);
            if (!Number.isInteger(productId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
                return res.status(400).json({ error: 'المنتجات أو الكميات غير صحيحة' });
            }
            quantities.set(productId, (quantities.get(productId) || 0) + quantity);
        }
        const productIds = [...quantities.keys()];
        const products = await prisma.product.findMany({ where: { id: { in: productIds }, store: { status: 'active' } } });
        if (products.length !== productIds.length || products.some(product => product.stock < quantities.get(product.id))) {
            return res.status(409).json({ error: 'إحدى المنتجات غير متاحة أو لا تملك مخزونًا كافيًا' });
        }

        const productById = new Map(products.map(product => [product.id, product]));
        const orderItems = productIds.map(productId => {
            const product = productById.get(productId);
            return { productId, quantity: quantities.get(productId), price: product.price };
        });
        const total = orderItems.reduce((sum, item) => sum + item.price * item.quantity, 0);

        const order = await prisma.$transaction(async transaction => {
            for (const item of orderItems) {
                const updated = await transaction.product.updateMany({
                    where: { id: item.productId, stock: { gte: item.quantity } },
                    data: { stock: { decrement: item.quantity } }
                });
                if (updated.count !== 1) throw new Error('INSUFFICIENT_STOCK');
            }
            return transaction.order.create({
                data: {
                    buyerId: req.user.id, total, paymentMethod,
                    paymentReference: paymentMethod === 'benefitpay' ? paymentReference : null,
                    customerName, customerPhone, deliveryAddress,
                    items: { create: orderItems }
                },
                include: { items: { include: { product: true } } }
            });
        });
        res.status(201).json(order);
    } catch (error) {
        if (error.message === 'INSUFFICIENT_STOCK') return res.status(409).json({ error: 'نفدت الكمية المتاحة أثناء تنفيذ الطلب' });
        console.error(error);
        res.status(500).json({ error: 'حدث خطأ أثناء إنشاء الطلب' });
    }
});

app.post('/api/products', requireAuth(['vendor', 'admin']), async (req, res) => {
    try {
        const { storeName, storeDescription, name, price, description, stock, imageUrl, contactPhone } = req.body;
        const numericPrice = Number(price);
        const numericStock = Number(stock);
        const trimmedName = String(name || '').trim();
        const trimmedStoreName = String(storeName || '').trim();
        const hasStoreId = req.body.storeId !== undefined;
        if ((!trimmedStoreName && !(req.user.role === 'admin' && hasStoreId)) ||
            trimmedStoreName.length > LIMITS.name ||
            !trimmedName || trimmedName.length > LIMITS.name ||
            String(description || '').length > LIMITS.text ||
            !Number.isFinite(numericPrice) || numericPrice < 0 ||
            !Number.isInteger(numericStock) || numericStock < 0) {
            return res.status(400).json({ error: 'يرجى تعبئة بيانات البائع والمتجر والمنتج بشكل صحيح' });
        }
        if (req.body.requiresPreorder !== undefined && typeof req.body.requiresPreorder !== 'boolean') {
            return res.status(400).json({ error: 'حالة الطلب المسبق غير صحيحة' });
        }
        let store;
        if (req.user.role === 'admin' && hasStoreId) {
            const storeId = Number(req.body.storeId);
            if (!Number.isInteger(storeId) || storeId < 1) {
                return res.status(400).json({ error: 'معرّف المتجر غير صحيح' });
            }
            store = await prisma.store.findFirst({ where: { id: storeId, vendorId: req.user.id } });
            if (!store) return res.status(404).json({ error: 'المتجر غير موجود في حساب المدير' });
        } else {
            store = await prisma.store.findFirst({ where: { name: trimmedStoreName, vendorId: req.user.id } });
        }
        if (!store) {
            if (req.user.role !== 'admin') {
                const existingStore = await prisma.store.findFirst({ where: { vendorId: req.user.id } });
                if (existingStore) {
                    return res.status(409).json({ error: 'يمكن للبائع إنشاء متجر واحد فقط' });
                }
            }
            store = await prisma.store.create({
                data: { name: trimmedStoreName, description: storeDescription?.trim() || null, vendorId: req.user.id }
            });
        }
        const trimmedContactPhone = String(contactPhone || '').trim();
        if (trimmedContactPhone && trimmedContactPhone.length > 30) {
            return res.status(400).json({ error: 'رقم التواصل طويل جدًا' });
        }
        await prisma.user.update({
            where: { id: req.user.id },
            data: { contactPhone: trimmedContactPhone || null }
        });
        const product = await prisma.product.create({
            data: {
                name: trimmedName,
                price: numericPrice,
                stock: numericStock,
                imageUrl: imageUrl?.trim() || null,
                description: description?.trim() || null,
                requiresPreorder: req.body.requiresPreorder === true,
                storeId: store.id
            },
            include: { store: true }
        });
        res.status(201).json(product);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'حدث خطأ أثناء إضافة المنتج' });
    }
});

app.get('/api/orders', requireAuth(['vendor', 'admin']), async (req, res) => {
    try {
        const requestedStoreId = req.query.storeId === undefined ? null : Number(req.query.storeId);
        if (requestedStoreId !== null && (!Number.isInteger(requestedStoreId) || requestedStoreId < 1)) {
            return res.status(400).json({ error: 'معرّف المتجر غير صحيح' });
        }
        if (requestedStoreId !== null) {
            const store = await prisma.store.findFirst({ where: { id: requestedStoreId, vendorId: req.user.id }, select: { id: true } });
            if (!store) return res.status(404).json({ error: 'المتجر غير موجود في حسابك' });
        }
        const filter = requestedStoreId !== null
            ? { items: { some: { product: { storeId: requestedStoreId } } } }
            : req.user.role === 'admin'
                ? {}
                : { items: { some: { product: { store: { vendorId: req.user.id } } } } };
        const itemFilter = requestedStoreId !== null
            ? { product: { storeId: requestedStoreId } }
            : req.user.role === 'admin'
                ? undefined
                : { product: { store: { vendorId: req.user.id } } };
        const orders = await prisma.order.findMany({
            where: filter,
            orderBy: { createdAt: 'desc' },
            include: {
                buyer: true,
                items: {
                    ...(itemFilter ? { where: itemFilter } : {}),
                    include: { product: true }
                }
            }
        });
        res.json(orders);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'حدث خطأ أثناء جلب الطلبات' });
    }
});

const updateProduct = async (req, res) => {
    try {
        const productId = Number(req.params.id);
        const product = await prisma.product.findUnique({ where: { id: productId }, include: { store: true } });
        if (!product || (req.user.role !== 'admin' && product.store.vendorId !== req.user.id)) {
            return res.status(404).json({ error: 'المنتج غير موجود' });
        }
        const data = {};
        if (req.body.name !== undefined) {
            const value = String(req.body.name).trim();
            if (!value || value.length > LIMITS.name) return res.status(400).json({ error: 'اسم المنتج غير صحيح' });
            data.name = value;
        }
        if (req.body.description !== undefined) {
            const value = String(req.body.description).trim();
            if (value.length > LIMITS.text) return res.status(400).json({ error: 'الوصف طويل جدًا' });
            data.description = value || null;
        }
        if (req.body.price !== undefined) {
            const price = Number(req.body.price);
            if (!Number.isFinite(price) || price < 0) return res.status(400).json({ error: 'السعر غير صحيح' });
            data.price = price;
        }
        if (req.body.stock !== undefined) {
            const stock = Number(req.body.stock);
            if (!Number.isInteger(stock) || stock < 0) return res.status(400).json({ error: 'المخزون غير صحيح' });
            data.stock = stock;
        }
        if (req.body.requiresPreorder !== undefined) {
            if (typeof req.body.requiresPreorder !== 'boolean') {
                return res.status(400).json({ error: 'حالة الطلب المسبق غير صحيحة' });
            }
            data.requiresPreorder = req.body.requiresPreorder;
        }
        if (req.body.imageUrl !== undefined) {
            const imageUrl = String(req.body.imageUrl).trim();
            const validImage = !imageUrl ||
                imageUrl.startsWith('/uploads/') ||
                /^https:\/\//i.test(imageUrl) ||
                /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(imageUrl);
            if (!validImage || imageUrl.length > 5 * 1024 * 1024) {
                return res.status(400).json({ error: 'رابط أو حجم صورة المنتج غير صالح' });
            }
            data.imageUrl = imageUrl || null;
        }
        const updated = await prisma.product.update({ where: { id: productId }, data, include: { store: true } });
        res.json(updated);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تعديل المنتج' });
    }
};

app.patch('/api/products/:id', requireAuth(['vendor', 'admin']), updateProduct);
app.put('/api/products/:id', requireAuth(['vendor', 'admin']), updateProduct);


app.delete('/api/products/:id', requireAuth(['vendor', 'admin']), async (req, res) => {
    try {
        const productId = Number(req.params.id);
        const product = await prisma.product.findUnique({ where: { id: productId }, include: { store: true } });
        if (!product || (req.user.role !== 'admin' && product.store.vendorId !== req.user.id)) {
            return res.status(404).json({ error: 'المنتج غير موجود' });
        }
        const usedInOrder = await prisma.orderItem.findFirst({ where: { productId } });
        if (usedInOrder) return res.status(409).json({ error: 'لا يمكن حذف منتج مرتبط بطلب سابق، عدّل مخزونه إلى صفر' });
        await prisma.product.delete({ where: { id: productId } });
        res.json({ ok: true });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر حذف المنتج' });
    }
});

app.delete('/api/orders/:id', requireAuth(['admin']), async (req, res) => {
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId < 1) {
        return res.status(400).json({ error: 'معرّف الطلب غير صحيح' });
    }

    try {
        const deleted = await prisma.$transaction(async transaction => {
            const order = await transaction.order.findUnique({
                where: { id: orderId },
                select: { id: true }
            });
            if (!order) return false;

            await transaction.orderItem.deleteMany({ where: { orderId } });
            await transaction.order.delete({ where: { id: orderId } });
            return true;
        });
        if (!deleted) return res.status(404).json({ error: 'الطلب غير موجود' });
        res.json({ ok: true, id: orderId });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر حذف الطلب' });
    }
});

app.patch('/api/orders/:id/status', requireAuth(['vendor', 'admin']), async (req, res) => {
    try {
        const orderId = Number(req.params.id);
        const allowedStatuses = ['pending', 'preparing', 'shipped', 'delivered', 'cancelled'];
        if (!allowedStatuses.includes(req.body.status)) return res.status(400).json({ error: 'حالة الطلب غير صحيحة' });
        const order = await prisma.order.findUnique({ where: { id: orderId }, include: { items: { include: { product: { include: { store: true } } } } } });
        const ownsOrder = order && (req.user.role === 'admin' || order.items.some(item => item.product.store.vendorId === req.user.id));
        if (!ownsOrder) return res.status(404).json({ error: 'الطلب غير موجود' });
        const updated = await prisma.order.update({ where: { id: orderId }, data: { status: req.body.status } });
        res.json(updated);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحديث حالة الطلب' });
    }
});

app.post('/api/auth/setup-admin', authLimiter, async (req, res) => {
    try {
        const adminExists = await prisma.user.findFirst({ where: { role: 'admin' }, select: { id: true } });
        if (adminExists) return res.status(409).json({ error: 'تم إعداد حساب المدير مسبقًا' });
        const name = String(req.body.name || '').trim();
        const email = String(req.body.email || '').trim().toLowerCase();
        const password = String(req.body.password || '');
        if (!name || name.length > LIMITS.name || !email || email.length > LIMITS.email || password.length < 8 || password.length > 200) {
            return res.status(400).json({ error: 'أدخل الاسم والبريد وكلمة مرور من 8 أحرف على الأقل' });
        }
        const passwordHash = await hashPassword(password);
        const admin = await prisma.user.create({ data: { name, email, passwordHash, role: 'admin' } });
        res.status(201).json({ id: admin.id, name: admin.name, email: admin.email, role: admin.role });
    } catch (error) {
        if (error.code === 'P2002') return res.status(409).json({ error: 'هذا البريد مستخدم مسبقًا' });
        console.error(error);
        res.status(500).json({ error: 'تعذر إعداد حساب المدير' });
    }
});

app.get('/api/admin/overview', requireAuth(['admin']), async (req, res) => {
    try {
        const [users, stores, products, orders, revenue, visitors, paidStores] = await Promise.all([
            prisma.user.count(),
            prisma.store.count(),
            prisma.product.count(),
            prisma.order.count(),
            prisma.order.aggregate({ _sum: { total: true }, where: { status: { not: 'cancelled' } } }),
            prisma.visitorEvent.findMany({ distinct: ['visitorKey'], select: { visitorKey: true } }),
            prisma.store.count({ where: { subscriptionPlan: { not: 'free' } } })
        ]);
        res.json({ users, stores, products, orders, visitors: visitors.length, paidStores, revenue: revenue._sum.total || 0 });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل إحصائيات الإدارة' });
    }
});

app.get('/api/admin/stores', requireAuth(['admin']), async (req, res) => {
    try {
        const stores = await prisma.store.findMany({ orderBy: { createdAt: 'desc' }, include: { vendor: true, products: true } });
        res.json(stores);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل المتاجر' });
    }
});

app.get('/api/admin/my-stores', requireAuth(['admin']), async (req, res) => {
    try {
        const stores = await prisma.store.findMany({
            where: { vendorId: req.user.id },
            orderBy: { createdAt: 'asc' },
            select: { id: true, name: true, description: true }
        });
        res.json(stores);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل متاجر المدير' });
    }
});

app.post('/api/admin/my-stores', requireAuth(['admin']), async (req, res) => {
    try {
        const name = String(req.body.name || '').trim();
        const description = String(req.body.description || '').trim();
        if (!name || name.length > LIMITS.name || description.length > LIMITS.text) {
            return res.status(400).json({ error: 'أدخل اسم متجر صحيحًا ووصفًا لا يتجاوز 2000 حرف' });
        }
        const store = await prisma.store.create({
            data: { name, description: description || null, vendorId: req.user.id },
            select: { id: true, name: true, description: true }
        });
        res.status(201).json(store);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر إنشاء المتجر' });
    }
});

app.patch('/api/admin/stores/:id', requireAuth(['admin']), async (req, res) => {
    try {
        const storeId = Number(req.params.id);
        const data = {};
        if (['active', 'suspended'].includes(req.body.status)) data.status = req.body.status;
        if (['free', 'bronze', 'silver', 'gold'].includes(req.body.subscriptionPlan)) data.subscriptionPlan = req.body.subscriptionPlan;
        if (req.body.subscriptionEndsAt !== undefined) data.subscriptionEndsAt = req.body.subscriptionEndsAt ? new Date(req.body.subscriptionEndsAt) : null;
        if (!Object.keys(data).length) return res.status(400).json({ error: 'بيانات المتجر غير صحيحة' });
        const store = await prisma.store.update({ where: { id: storeId }, data, include: { vendor: true, products: true } });
        res.json(store);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحديث المتجر' });
    }
});

// إعدادات الدفع العامة (اسم/رقم بنفت وصورة QR) التي يراها المشتري في صفحة الدفع
app.get('/api/payment-info', async (req, res) => {
    try {
        res.json(await getPaymentSettings());
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل بيانات الدفع' });
    }
});

// مراجعة دفعة تحويل بنفت لطلب منتج (المدير فقط): تأكيد استلام المبلغ أو رفضه
app.post('/api/admin/orders/:id/payment', requireAuth(['admin']), async (req, res) => {
    try {
        const orderId = Number(req.params.id);
        const action = String(req.body.action || '');
        if (!Number.isInteger(orderId) || !['approve', 'reject'].includes(action)) {
            return res.status(400).json({ error: 'طلب غير صالح' });
        }
        const order = await prisma.order.findUnique({ where: { id: orderId } });
        if (!order) return res.status(404).json({ error: 'الطلب غير موجود' });
        if (order.paymentMethod !== 'benefitpay') {
            return res.status(400).json({ error: 'هذا الطلب ليس تحويل بنفت' });
        }
        const updated = await prisma.order.update({
            where: { id: orderId },
            data: { paymentStatus: action === 'approve' ? 'paid' : 'rejected' }
        });
        res.json(updated);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحديث حالة الدفع' });
    }
});

app.get('/api/vendor/store', requireAuth(['vendor', 'admin']), async (req, res) => {
    try {
        const store = await prisma.store.findFirst({ where: { vendorId: req.user.id }, orderBy: { createdAt: 'asc' } });
        res.json(store);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل إعدادات المتجر' });
    }
});

app.patch('/api/vendor/store', requireAuth(['vendor', 'admin']), async (req, res) => {
    try {
        const store = await prisma.store.findFirst({ where: { vendorId: req.user.id }, orderBy: { createdAt: 'asc' } });
        if (!store) return res.status(404).json({ error: 'أضف منتجًا لإنشاء متجرك أولًا' });
        const data = {};
        for (const field of ['name', 'description', 'logoUrl', 'welcomeText']) {
            if (req.body[field] !== undefined) {
                const value = String(req.body[field]).trim();
                if (value.length > LIMITS.text) return res.status(400).json({ error: 'أحد الحقول طويل جدًا' });
                data[field] = value || null;
            }
        }
        for (const field of ['themeColor', 'accentColor']) {
            if (req.body[field] !== undefined && /^#[0-9a-fA-F]{6}$/.test(req.body[field])) data[field] = req.body[field];
        }
        if (req.body.layoutOrder !== undefined) {
            const order = String(req.body.layoutOrder).split(',');
            if (order.length === 2 && new Set(order).size === 2 && order.every(section => ['hero', 'products'].includes(section))) data.layoutOrder = order.join(',');
        }
        const updated = await prisma.store.update({ where: { id: store.id }, data });
        res.json(updated);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر حفظ واجهة المتجر' });
    }
});

app.get('/api/stores/:id', async (req, res) => {
    try {
        const store = await prisma.store.findFirst({
            where: { id: Number(req.params.id), status: 'active' },
            select: {
                id: true,
                name: true,
                description: true,
                logoUrl: true,
                welcomeText: true,
                themeColor: true,
                accentColor: true,
                layoutOrder: true,
                products: { orderBy: { createdAt: 'desc' } }
            }
        });
        if (!store) return res.status(404).json({ error: 'المتجر غير موجود أو موقوف' });
        res.json(store);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل المتجر' });
    }
});

// حالة متابعة الزبون للمتجر + عدد المتابعين (عام — يعتمد على جلسة الدخول)
app.get('/api/stores/:id/follow-status', async (req, res) => {
    try {
        const storeId = Number(req.params.id);
        const user = await currentUser(req);
        const [count, follow] = await Promise.all([
            prisma.follow.count({ where: { storeId } }),
            user ? prisma.follow.findFirst({ where: { storeId, userId: user.id } }) : null
        ]);
        res.json({ follows: Boolean(follow), count });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل حالة المتابعة' });
    }
});

// تبديل متابعة/إلغاء متابعة متجر (للمستخدمين المسجّلين)
app.post('/api/stores/:id/follow', requireAuth(['buyer', 'vendor', 'admin']), async (req, res) => {
    try {
        const storeId = Number(req.params.id);
        const store = await prisma.store.findUnique({ where: { id: storeId } });
        if (!store) return res.status(404).json({ error: 'المتجر غير موجود' });
        const existing = await prisma.follow.findFirst({ where: { storeId, userId: req.user.id } });
        if (existing) {
            await prisma.follow.delete({ where: { id: existing.id } });
        } else {
            await prisma.follow.create({ data: { storeId, userId: req.user.id } });
        }
        const count = await prisma.follow.count({ where: { storeId } });
        res.json({ follows: !existing, count });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحديث المتابعة' });
    }
});

// قائمة متابعي متجر البائع (للبائع نفسه أو المدير)
app.get('/api/vendor/followers', requireAuth(['vendor', 'admin']), async (req, res) => {
    try {
        const store = await prisma.store.findFirst({ where: { vendorId: req.user.id }, orderBy: { createdAt: 'asc' } });
        if (!store) return res.json({ count: 0, followers: [] });
        const follows = await prisma.follow.findMany({
            where: { storeId: store.id },
            include: { user: { select: { id: true, name: true, email: true } } },
            orderBy: { createdAt: 'desc' }
        });
        res.json({
            storeId: store.id,
            storeName: store.name,
            count: follows.length,
            followers: follows.map(f => ({ id: f.user.id, name: f.user.name, email: f.user.email, followedAt: f.createdAt }))
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل المتابعين' });
    }
});

app.get('/api/my-orders', requireAuth(['buyer', 'vendor', 'admin']), async (req, res) => {
    try {
        const orders = await prisma.order.findMany({
            where: { buyerId: req.user.id },
            orderBy: { createdAt: 'desc' },
            include: { items: { include: { product: { include: { store: true } } } } }
        });
        res.json(orders);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل طلباتك' });
    }
});

app.post('/api/feedback', async (req, res) => {
    try {
        const rating = Number(req.body.rating);
        const requestedAudience = String(req.body.audience || '');
        const comment = String(req.body.comment || '').trim();
        const suggestion = String(req.body.suggestion || '').trim();
        const user = await currentUser(req);
        const audience = user?.role === 'vendor' ? 'vendor' : user?.role === 'buyer' ? 'buyer' : requestedAudience;
        if (!Number.isInteger(rating) || rating < 1 || rating > 5 || !['vendor', 'buyer'].includes(audience) ||
            (!comment && !suggestion) || comment.length > LIMITS.text || suggestion.length > LIMITS.text) {
            return res.status(400).json({ error: 'اختر نوع الحساب والتقييم وأدخل رأيًا أو اقتراحًا' });
        }
        const feedback = await prisma.feedback.create({ data: { rating, audience, comment: comment || null, suggestion: suggestion || null, userId: user?.id || null } });
        res.status(201).json({ id: feedback.id });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر إرسال رأيك' });
    }
});

app.get('/api/admin/feedback', requireAuth(['admin']), async (req, res) => {
    try {
        const [items, unread] = await Promise.all([
            prisma.feedback.findMany({ orderBy: { createdAt: 'desc' }, include: { user: true }, take: 100 }),
            prisma.feedback.count({ where: { readAt: null } })
        ]);
        res.json({ items, unread });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل آراء الجمهور' });
    }
});

app.patch('/api/admin/feedback/:id/read', requireAuth(['admin']), async (req, res) => {
    try {
        const feedback = await prisma.feedback.update({ where: { id: Number(req.params.id) }, data: { readAt: new Date() } });
        res.json(feedback);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحديث الإشعار' });
    }
});

app.post('/api/admin/stores/:id/renew', requireAuth(['admin']), async (req, res) => {
    try {
        const plan = String(req.body.subscriptionPlan || '');
        const months = Number(req.body.months);
        if (!['bronze', 'silver', 'gold'].includes(plan) || ![1, 12].includes(months)) {
            return res.status(400).json({ error: 'اختر باقة ومدة صحيحتين' });
        }
        const store = await prisma.store.findUnique({ where: { id: Number(req.params.id) } });
        if (!store) return res.status(404).json({ error: 'المتجر غير موجود' });
        const start = store.subscriptionEndsAt && store.subscriptionEndsAt > new Date() ? store.subscriptionEndsAt : new Date();
        const endsAt = new Date(start);
        endsAt.setMonth(endsAt.getMonth() + months);
        const updated = await prisma.store.update({
            where: { id: store.id },
            data: { subscriptionPlan: plan, subscriptionEndsAt: endsAt, status: 'active' }
        });
        return res.json(updated);
    } catch (error) {
        console.error(error);
        return res.status(500).json({ error: 'تعذر تجديد الاشتراك' });
    }
});

// قائمة الباقات + حالة اشتراك متجر البائع الحالي (إن كان مسجّلًا الدخول كبائع)
app.get('/api/subscriptions/plans', async (req, res) => {
    try {
        const plans = Object.entries(SUB_PLANS).map(([id, p]) => ({
            id, label: p.label, monthlyMinor: p.monthlyMinor, currency: SUB_CURRENCY
        }));
        let store = null;
        let pendingPayment = null;
        const user = await currentUser(req);
        if (user && (user.role === 'vendor' || user.role === 'admin')) {
            const s = await prisma.store.findFirst({ where: { vendorId: user.id }, orderBy: { createdAt: 'desc' } });
            if (s) {
                store = { id: s.id, name: s.name, subscriptionPlan: s.subscriptionPlan, subscriptionEndsAt: s.subscriptionEndsAt };
                const p = await prisma.payment.findFirst({ where: { storeId: s.id, status: 'pending' }, orderBy: { createdAt: 'desc' } });
                if (p) pendingPayment = { id: p.id, plan: p.plan, months: p.months, amount: p.amount, reference: p.reference, createdAt: p.createdAt };
            }
        }
        const payment = await getPaymentSettings();
        res.json({ plans, months: SUB_MONTHS, store, pendingPayment, payment });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل الباقات' });
    }
});

// إرسال إثبات دفع بنفت (BenefitPay) للمراجعة. السعر يُحسب خادميًا م�� الكتالوج فقط،
// ولا يُفعَّل الاشتراك إلا بعد أن يؤكّد المدير استلام المبلغ يدويًا.
app.post('/api/subscriptions/submit', requireAuth(['vendor', 'admin']), async (req, res) => {
    try {
        const plan = String(req.body.plan || '');
        const months = Number(req.body.months);
        const reference = String(req.body.reference || '').trim();
        const senderName = String(req.body.senderName || '').trim().slice(0, 80) || null;

        if (!SUB_PLANS[plan] || !SUB_MONTHS.includes(months)) {
            return res.status(400).json({ error: 'اختر باقة ومدة صحيحتين' });
        }
        if (reference.length < 3 || reference.length > 60) {
            return res.status(400).json({ error: 'أدخل رقم مرجع عملية بنفت (بين 3 و60 خانة)' });
        }

        const store = await prisma.store.findFirst({ where: { vendorId: req.user.id }, orderBy: { createdAt: 'desc' } });
        if (!store) return res.status(404).json({ error: 'لا يوجد متجر مرتبط بحسابك. أنشئ متجرك أولًا.' });

        // منع تكدّس طلبات قيد المراجعة لنفس المتجر
        const existing = await prisma.payment.findFirst({ where: { storeId: store.id, status: 'pending' } });
        if (existing) {
            return res.status(409).json({ error: 'لديك طلب دفع قيد المراجعة بالفعل. انتظر تأكيد المدير أو تواصل معنا.' });
        }

        const payment = await prisma.payment.create({
            data: {
                storeId: store.id, userId: req.user.id, plan, months,
                amount: SUB_PLANS[plan].monthlyMinor * months, currency: SUB_CURRENCY,
                method: 'benefitpay', reference, senderName, status: 'pending'
            }
        });
        res.json({ ok: true, id: payment.id });
    } catch (error) {
        console.error('BenefitPay submit error:', error.message);
        res.status(500).json({ error: 'تعذر إرسال طلب الدفع' });
    }
});

// قائمة مدفوعات الاشتراكات لمراجعتها (المدير فقط) — الأحدث/المعلّقة أولًا
app.get('/api/admin/payments', requireAuth(['admin']), async (req, res) => {
    try {
        const payments = await prisma.payment.findMany({
            orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
            take: 200
        });
        const storeIds = [...new Set(payments.map(p => p.storeId))];
        const stores = await prisma.store.findMany({ where: { id: { in: storeIds } }, select: { id: true, name: true } });
        const storeMap = Object.fromEntries(stores.map(s => [s.id, s.name]));
        res.json(payments.map(p => ({
            id: p.id, storeId: p.storeId, storeName: storeMap[p.storeId] || '—',
            plan: p.plan, months: p.months, amount: p.amount, currency: p.currency,
            reference: p.reference, senderName: p.senderName, status: p.status, createdAt: p.createdAt
        })));
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل المدفوعات' });
    }
});

// تأكيد/رفض دفعة بنفت (المدير فقط). عند التأكيد يُفعَّل الاشتراك مرة واحدة فقط.
app.post('/api/admin/payments/:id/review', requireAuth(['admin']), async (req, res) => {
    try {
        const id = Number(req.params.id);
        const action = String(req.body.action || '');
        if (!Number.isInteger(id) || !['approve', 'reject'].includes(action)) {
            return res.status(400).json({ error: 'طلب غير صالح' });
        }
        const payment = await prisma.payment.findUnique({ where: { id } });
        if (!payment) return res.status(404).json({ error: 'الدفعة غير موجودة' });
        if (payment.status !== 'pending') {
            return res.status(409).json({ error: 'تمت مراجعة هذه الدفعة مسبقًا' });
        }

        if (action === 'reject') {
            const updated = await prisma.payment.update({
                where: { id }, data: { status: 'rejected', reviewedById: req.user.id, reviewedAt: new Date() }
            });
            return res.json({ ok: true, status: updated.status });
        }

        const store = await prisma.store.findUnique({ where: { id: payment.storeId } });
        if (!store) return res.status(404).json({ error: 'المتجر غير موجود' });

        // تمديد من نهاية الاشتراك الحالي إن كان ساريًا، وإلا من الآن
        const start = store.subscriptionEndsAt && store.subscriptionEndsAt > new Date() ? store.subscriptionEndsAt : new Date();
        const endsAt = new Date(start);
        endsAt.setMonth(endsAt.getMonth() + payment.months);

        await prisma.$transaction([
            prisma.payment.update({
                where: { id }, data: { status: 'approved', reviewedById: req.user.id, reviewedAt: new Date() }
            }),
            prisma.store.update({
                where: { id: store.id },
                data: { subscriptionPlan: payment.plan, subscriptionEndsAt: endsAt, status: 'active' }
            })
        ]);
        res.json({ ok: true, status: 'approved' });
    } catch (error) {
        console.error('Payment review error:', error.message);
        res.status(500).json({ error: 'تعذر تحديث حالة الدفعة' });
    }
});

// قراءة/تعديل إعدادات بنفت الخاصة بالمنصّة (المدير فقط)
app.get('/api/settings/payment', requireAuth(['admin']), async (req, res) => {
    try {
        res.json(await getPaymentSettings());
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل الإعدادات' });
    }
});

app.put('/api/settings/payment', requireAuth(['admin']), async (req, res) => {
    try {
        // الاسم والملاحظة فقط — صورة QR تُرفع عبر مسار مستقل حتى لا يمسحها حفظ النموذج
        const values = {
            benefitpay_name: String(req.body.name || '').trim().slice(0, 80),
            benefitpay_note: String(req.body.note || '').trim().slice(0, 300)
        };
        await prisma.$transaction(
            Object.entries(values).map(([key, value]) =>
                prisma.setting.upsert({ where: { key }, update: { value }, create: { key, value } })
            )
        );
        res.json(await getPaymentSettings());
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر حفظ الإعدادات' });
    }
});

// رفع صورة رمز QR الخاصة ببنفت (المدير فقط). تُرسَل كـ data URL وتُحفظ ملفًا في public/uploads.
app.put('/api/settings/payment/qr', requireAuth(['admin']), express.json({ limit: '3mb' }), async (req, res) => {
    try {
        const dataUrl = String(req.body.dataUrl || '');
        const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
        if (!match) return res.status(400).json({ error: 'صيغة صورة غير صالحة (PNG أو JPEG أو WEBP فقط)' });

        const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
        const buffer = Buffer.from(match[2], 'base64');
        if (buffer.length > 2 * 1024 * 1024) return res.status(413).json({ error: 'حجم الصورة كبير جدًا (الحد 2 ميغابايت)' });

        // حذف صورة QR سابقة إن كانت مخزّنة في مجلد الرفع
        const prev = await prisma.setting.findUnique({ where: { key: 'benefitpay_qr' } });
        if (prev?.value?.startsWith('/uploads/')) {
            fs.promises.unlink(path.join(__dirname, 'public', prev.value)).catch(() => {});
        }

        const filename = `benefitpay-qr-${Date.now()}.${ext}`;
        await fs.promises.writeFile(path.join(UPLOAD_DIR, filename), buffer);
        const value = `/uploads/${filename}`;
        await prisma.setting.upsert({ where: { key: 'benefitpay_qr' }, update: { value }, create: { key: 'benefitpay_qr', value } });

        res.json(await getPaymentSettings());
    } catch (error) {
        console.error('QR upload error:', error.message);
        res.status(500).json({ error: 'تعذر رفع صورة QR' });
    }
});

// إصلاح ثغرة IDOR: كان يقبل userId من جسم الطلب عند عدم تسجيل الدخول (انتحال أي مستخدم).
// الآن يُشتق userId من الجلسة فقط.
app.post('/api/subscriptions/request-refund', async (req, res) => {
    try {
        const { benefitPhone, feedbackReason } = req.body;
        const user = await currentUser(req);

        if (!user) {
            return res.status(401).json({ error: 'يرجى تسجيل الدخول أولاً لإرسال طلب الاسترداد' });
        }
        const phone = String(benefitPhone || '').trim();
        if (!phone || phone.length > LIMITS.phone) {
            return res.status(400).json({ error: 'يرجى إدخال رقم الهاتف المرتبط بنفت' });
        }

        const store = await prisma.store.findFirst({
            where: { vendorId: user.id },
            orderBy: { createdAt: 'desc' }
        });

        if (!store) {
            return res.status(404).json({ error: 'لا توجد بيانات متجر مسجلة لحسابك.' });
        }

        const hoursPassed = (Date.now() - new Date(store.createdAt).getTime()) / (1000 * 60 * 60);
        if (hoursPassed > 24) {
            return res.status(400).json({ error: 'عذراً، لقد تجاوزت فترة الـ 24 ساعة لاسترداد المبلغ.' });
        }

        const refund = await prisma.refundRequest.create({
            data: {
                userId: user.id,
                benefitPhone: phone,
                feedbackReason: String(feedbackReason || 'لم يتم الاستفادة').trim().slice(0, LIMITS.text),
                status: 'pending'
            }
        });

        return res.status(201).json({
            success: true,
            message: 'تم استلام طلب الاسترداد بنجاح وسيتم تحويل المبلغ إلى رقم بنفت الخاص بك.',
            refundId: refund.id
        });

    } catch (error) {
        console.error("Refund Error:", error);
        return res.status(500).json({ error: 'حدث خطأ أثناء معالجة طلب الاسترداد.' });
    }
});

app.get('/api/admin/refunds', requireAuth(['admin']), async (req, res) => {
    try {
        const refunds = await prisma.refundRequest.findMany({
            orderBy: { createdAt: 'desc' },
            include: { user: { include: { stores: true } } }
        });
        res.json(refunds);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحميل طلبات الاسترداد' });
    }
});

app.patch('/api/admin/refunds/:id', requireAuth(['admin']), async (req, res) => {
    try {
        const refundId = Number(req.params.id);
        const { status } = req.body;
        if (!['pending', 'approved', 'rejected'].includes(status)) {
            return res.status(400).json({ error: 'حالة الطلب غير صحيحة' });
        }
        const updated = await prisma.refundRequest.update({
            where: { id: refundId },
            data: { status }
        });
        res.json(updated);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'تعذر تحديث حالة طلب الاسترداد' });
    }
});

// إصلاح ثغرة حرجة: كان هذا المسار مكشوفًا بلا مصادقة ويضع userId=1 افتراضيًا.
// الآن يتطلب دور admin ويستلزم userId صحيحًا لمستخدم موجود.
app.post('/api/admin/refund', requireAuth(['admin']), async (req, res) => {
    try {
        const phone = String(req.body.benefitPhone || req.body.transactionId || '').trim();
        if (!phone || phone.length > LIMITS.phone) {
            return res.status(400).json({ error: 'يرجى إدخال رقم هاتف بنفت أو رقم المعاملة' });
        }
        const userId = Number(req.body.userId);
        if (!Number.isInteger(userId)) return res.status(400).json({ error: 'معرّف المستخدم غير صحيح' });
        const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
        if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });
        const refund = await prisma.refundRequest.create({
            data: {
                userId,
                benefitPhone: phone,
                feedbackReason: String(req.body.feedbackReason || 'طلب استرداد من لوحة الإدارة').trim().slice(0, LIMITS.text),
                status: 'pending'
            }
        });
        res.status(201).json({ success: true, message: 'تم استلام طلب الاسترداد بنجاح', refundId: refund.id });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'حدث خطأ أثناء معالجة طلب الاسترداد' });
    }
});

// مسار فحص الصحة (يطابق النسخة المنشورة على Render)
app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', uptime: process.uptime() });
});

// مسار احتياطي لغير الموجود + معالج أخطاء عام حتى لا يتوقف الخادم على خطأ غير متوقع
app.use((req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'المسار غير موجود' });
    res.status(404).sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use((error, req, res, next) => {
    console.error('Unhandled error:', error);
    res.status(500).json({ error: 'حدث خطأ غير متوقع' });
});

app.listen(PORT, () => {
    console.log(`السيرفر يعمل على المنفذ ${PORT}`);
});
