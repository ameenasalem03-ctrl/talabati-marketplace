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
