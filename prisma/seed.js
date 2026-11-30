// سكريبت بيانات تجريبية (seed) لقاعدة البيانات المحلية (SQLite).
// ينشئ: مدير عام (admin)، بائع (vendor) مع متجر مفعّل، و4 منتجات تابعة لمتجر البائع.
// آمن للتشغيل المتكرر: يستخدم upsert للمستخدمين والمتجر، ويحدّث منتجات متجر البذر فقط.
// التشغيل:  node prisma/seed.js   (من مجلد المشروع)

require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

// نفس خوارزمية تشفير كلمة المرور المستخدمة في server.js (scrypt + salt)
function hashPassword(password) {
    return new Promise((resolve, reject) => {
        const salt = crypto.randomBytes(16).toString('hex');
        crypto.scrypt(password, salt, 64, (error, derivedKey) => {
            if (error) reject(error);
            else resolve(`${salt}:${derivedKey.toString('hex')}`);
        });
    });
}

const ADMIN = { name: 'المدير العام', email: 'admin@talabati.bh', password: 'Admin@1234' };
const VENDOR = { name: 'أم محمد', email: 'vendor@talabati.bh', password: 'Vendor@1234' };
const STORE = {
    name: 'مطبخ أم محمد للأكلات المنزلية',
    description: 'أكلات بيتية بحرينية طازجة من مطبخ منزلي موثوق.',
    themeColor: '#54733b',
    accentColor: '#dfeedd',
    status: 'active',
    subscriptionPlan: 'bronze'
};

// الأسعار بالدينار البحريني (BHD)
const PRODUCTS = [
    { name: 'عسل سدر جبلي', price: 7.5, stock: 25, description: 'عسل سدر طبيعي 100% بسعة 500 غرام، مناسب للاستخدام اليومي والهدايا.' },
    { name: 'تمر خلاص فاخر 1 كغ', price: 3.2, stock: 40, description: 'تمر خلاص بحريني مختار بعناية، معبأ في عبوة محكمة 1 كغ.' },
    { name: 'مخلل خضار بيتي', price: 1.8, stock: 60, description: 'مخلل خضار موسمي منزلي التحضير، عبوة 500 غرام.' },
    { name: 'كيك التمر الصحي', price: 2.5, stock: 30, description: 'كيك تمر خالٍ من السكر المضاف، مخبوز طازجًا عند الطلب.' }
];

async function upsertUser({ name, email, password, role, vendorEnabled }) {
    const passwordHash = await hashPassword(password);
    return prisma.user.upsert({
        where: { email },
        update: { name, passwordHash, role, vendorEnabled },
        create: { name, email, passwordHash, role, vendorEnabled }
    });
}

async function main() {
    // 1) الحسابات
    const admin = await upsertUser({ ...ADMIN, role: 'admin', vendorEnabled: true });
    const vendor = await upsertUser({ ...VENDOR, role: 'vendor', vendorEnabled: true });

    // 2) متجر البائع (مفعّل)
    let store = await prisma.store.findFirst({ where: { vendorId: vendor.id, name: STORE.name } });
    if (store) {
        store = await prisma.store.update({ where: { id: store.id }, data: { ...STORE } });
    } else {
        store = await prisma.store.create({ data: { ...STORE, vendorId: vendor.id } });
    }

    // 3) المنتجات: نحدّث منتجات هذا المتجر فقط (آمن للتشغيل المتكرر)
    await prisma.product.deleteMany({ where: { storeId: store.id } });
    for (const p of PRODUCTS) {
        await prisma.product.create({ data: { ...p, storeId: store.id } });
    }

    const productCount = await prisma.product.count({ where: { storeId: store.id } });

    console.log('تم إنشاء البيانات التجريبية بنجاح:');
    console.log('--------------------------------------------------');
    console.log('حساب المدير العام:');
    console.log(`  البريد الإلكتروني: ${admin.email}`);
    console.log(`  كلمة المرور:        ${ADMIN.password}`);
    console.log('--------------------------------------------------');
    console.log('حساب البائع:');
    console.log(`  البريد الإلكتروني: ${vendor.email}`);
    console.log(`  كلمة المرور:        ${VENDOR.password}`);
    console.log(`  المتجر:            ${store.name} (الحالة: ${store.status})`);
    console.log('--------------------------------------------------');
    console.log(`المنتجات في المتجر: ${productCount}`);
    PRODUCTS.forEach(p => console.log(`  - ${p.name} | ${p.price.toFixed(3)} د.ب | مخزون ${p.stock}`));
    console.log('--------------------------------------------------');
}

main()
    .then(() => prisma.$disconnect())
    .catch(async (error) => {
        console.error('فشل إنشاء البيانات التجريبية:', error);
        await prisma.$disconnect();
        process.exit(1);
    });
