(() => {
  const lightbox = document.getElementById('product-lightbox');
  const image = document.getElementById('product-lightbox-image');
  const closeButton = document.getElementById('product-lightbox-close');
  if (!lightbox || !image || !closeButton) return;

  const close = () => {
    lightbox.hidden = true;
    image.removeAttribute('src');
  };

  document.addEventListener('click', event => {
    const trigger = event.target.closest('[data-lightbox-src]');
    if (trigger) {
      image.src = trigger.dataset.lightboxSrc;
      image.alt = trigger.dataset.lightboxAlt || 'صورة المنتج مكبرة';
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
    if (event.key === 'Escape' && !lightbox.hidden) close();
  });
})();
