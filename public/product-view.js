(() => {
  const lightbox = document.getElementById('product-lightbox');
  const image = document.getElementById('product-lightbox-image');
  const closeButton = document.getElementById('product-lightbox-close');
  const imageZoom = document.getElementById('product-image-zoom');
  const zoomImage = document.getElementById('product-image-zoom-full');
  const zoomCloseButton = document.getElementById('product-image-zoom-close');
  if (!lightbox || !image || !closeButton) return;
  let lastTrigger;
  let lastZoomTrigger;

  const closeImageZoom = () => {
    if (!imageZoom || !zoomImage) return;
    imageZoom.hidden = true;
    zoomImage.removeAttribute('src');
    lastZoomTrigger?.focus();
    lastZoomTrigger = null;
  };

  const close = () => {
    lightbox.hidden = true;
    image.removeAttribute('src');
    lastTrigger?.focus();
    lastTrigger = null;
  };

  document.addEventListener('click', event => {
    const zoomTrigger = event.target.closest('[data-image-zoom]');
    if (zoomTrigger && imageZoom && zoomImage) {
      lastZoomTrigger = zoomTrigger;
      zoomImage.src = image.src;
      zoomImage.alt = image.alt || 'صورة الطبق بالحجم الكامل';
      imageZoom.hidden = false;
      zoomCloseButton?.focus();
      return;
    }

    if (imageZoom && (event.target === imageZoom || event.target.closest('#product-image-zoom-close'))) {
      closeImageZoom();
      return;
    }

    const trigger = event.target.closest('[data-product-modal]');
    if (trigger) {
      lastTrigger = trigger;
      const title = document.getElementById('product-lightbox-title');
      const description = document.getElementById('product-lightbox-description');
      const store = document.getElementById('product-lightbox-store');
      const price = document.getElementById('product-lightbox-price');
      const preorder = document.getElementById('product-lightbox-preorder');
      const contact = document.getElementById('product-lightbox-contact');
      const addButton = document.getElementById('product-lightbox-add');

      image.src = trigger.dataset.image;
      image.alt = trigger.dataset.name || 'صورة المنتج';
      title.textContent = trigger.dataset.name || '';
      description.textContent = trigger.dataset.description || '';
      store.textContent = trigger.dataset.store || '';
      price.textContent = `${Number(trigger.dataset.price).toFixed(3)} د.ب`;
      preorder.hidden = trigger.dataset.preorder !== 'true';
      contact.hidden = !trigger.dataset.contact;
      if (trigger.dataset.contact) {
        contact.href = `tel:${trigger.dataset.contact}`;
        contact.textContent = `اتصال بالبائع: ${trigger.dataset.contact}`;
      } else {
        contact.removeAttribute('href');
        contact.textContent = '';
      }

      if (addButton) {
        addButton.dataset.id = trigger.dataset.id;
        addButton.dataset.name = trigger.dataset.name;
        addButton.dataset.price = trigger.dataset.price;
        addButton.dataset.image = trigger.dataset.image;
        addButton.dataset.preorder = trigger.dataset.preorder;
      }
      lightbox.hidden = false;
      closeButton.focus();
      return;
    }

    if (event.target === lightbox || event.target.closest('#product-lightbox-close')) close();

    const addButton = event.target.closest('[data-add-cart]');
    if (!addButton) return;

    let cart;
    try {
      const saved = JSON.parse(localStorage.getItem('cart') || '[]');
      cart = Array.isArray(saved) ? saved : [];
    } catch {
      cart = [];
    }

    const id = Number(addButton.dataset.id);
    const existing = cart.find(item => Number(item.id) === id);
    if (existing) {
      existing.quantity = Number(existing.quantity || 0) + 1;
      existing.requiresPreorder = addButton.dataset.preorder === 'true';
    } else {
      cart.push({
        id,
        name: addButton.dataset.name,
        price: Number(addButton.dataset.price),
        imageUrl: addButton.dataset.image,
        requiresPreorder: addButton.dataset.preorder === 'true',
        quantity: 1
      });
    }

    localStorage.setItem('cart', JSON.stringify(cart));
    const message = document.getElementById('catalog-message');
    if (message) message.textContent = `تمت إضافة "${addButton.dataset.name}" إلى السلة.`;
    document.dispatchEvent(new CustomEvent('cart:updated', { detail: { cart } }));
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (imageZoom && !imageZoom.hidden) {
      closeImageZoom();
      return;
    }
    if (!lightbox.hidden) close();
  });
})();
/* إشعار منبثق أنيق عند الضغط على أضف للسلة */
document.addEventListener('click', function (e) {
  const btn = e.target.closest('[data-add-cart], .catalog-add-button');
  if (!btn) return;
  let toast = document.getElementById('cart-toast-alert');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'cart-toast-alert';
    toast.style.cssText = 'position:fixed;bottom:28px;left:50%;transform:translateX(-50%) translateY(20px);background:#1E1E1E;color:#FFFFFF;padding:12px 24px;border-radius:14px;font-weight:700;font-size:15px;box-shadow:0 8px 24px rgba(0,0,0,0.2);z-index:99999;opacity:0;transition:all 0.3s ease;border:1px solid #C59B6D;display:flex;align-items:center;gap:8px;';
    document.body.appendChild(toast);
  }
  toast.innerHTML = '<span style="color:#E5A93C;font-size:18px;">✓</span><span>تمت الإضافة إلى السلة بنجاح</span>';
  requestAnimationFrame(() => {
    toast.style.opacity = '1';
    toast.style.transform = 'translateX(-50%) translateY(0)';
  });
  clearTimeout(window._cartToastTimer);
  window._cartToastTimer = setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(-50%) translateY(20px)';
  }, 2400);
});
/* دعم عرض عدة صور لنفس المنتج مع أسهم التنقل والصور المصغرة */
(function () {
  let allProductsCache = null;
  async function getProductImages(id) {
    try {
      if (!allProductsCache) {
        const res = await fetch('/api/products');
        const data = await res.json();
        allProductsCache = Array.isArray(data) ? data : (data.products || []);
      }
      const item = allProductsCache.find(p => String(p.id) === String(id));
      if (!item) return [];
      const extra = item.images ? (typeof item.images === 'string' ? JSON.parse(item.images) : item.images) : [];
      return [item.imageUrl, ...(Array.isArray(extra) ? extra : [])].filter((v, i, a) => v && a.indexOf(v) === i);
    } catch { return []; }
  }

  document.addEventListener('click', async (e) => {
    const trigger = e.target.closest('[data-product-modal]');
    if (!trigger) return;
    const id = trigger.dataset.id || JSON.parse(trigger.dataset.productModal || '{}').id;
    const imgs = await getProductImages(id);
    const box = document.getElementById('product-lightbox');
    if (!box || imgs.length <= 1) return;

    const mainImg = box.querySelector('img');
    if (!mainImg) return;
    let idx = 0;

    let gallery = box.querySelector('.multi-img-bar');
    if (!gallery) {
      gallery = document.createElement('div');
      gallery.className = 'multi-img-bar';
      gallery.style.cssText = 'display:flex;gap:8px;justify-content:center;align-items:center;margin:10px 0;flex-wrap:wrap;';
      mainImg.parentElement.insertAdjacentElement('afterend', gallery);
    }

    const render = () => {
      mainImg.src = imgs[idx];
      gallery.innerHTML = `
        <button type="button" class="g-prev" style="padding:4px 10px;border-radius:8px;cursor:pointer;">‹</button>
        ${imgs.map((src, i) => `<img src="${src}" data-i="${i}" style="width:48px;height:48px;object-fit:cover;border-radius:8px;cursor:pointer;border:2px solid ${i === idx ? '#54733B' : '#E2DDD3'};">`).join('')}
        <button type="button" class="g-next" style="padding:4px 10px;border-radius:8px;cursor:pointer;">›</button>
      `;
      gallery.querySelector('.g-prev').onclick = () => { idx = (idx - 1 + imgs.length) % imgs.length; render(); };
      gallery.querySelector('.g-next').onclick = () => { idx = (idx + 1) % imgs.length; render(); };
      gallery.querySelectorAll('img').forEach(el => { el.onclick = () => { idx = Number(el.dataset.i); render(); }; });
    };
    render();
  });
})();
